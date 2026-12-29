// Provenance: Mue's own source-map handling (ADR 0018 "P3"). Written from:
// - the Source Map v3 format as specified in ECMA-426 (version, sources, sourcesContent, names, mappings; index maps
//   with `sections` are refused here);
// - the Debug ID convention as Bun 1.3 (`bun build --sourcemap`) and rolldown / Vite 8 (`sourcemapDebugIds`) write it,
//   `//# debugId=<id>` at the end of the minified file and `"debugId"` in its map, and as the MIT-licensed
//   `@sentry/core` (`debug-ids.js`) reads it into `debug_meta.images[]` (`{type: "sourcemap", code_file, debug_id}`);
// - `@jridgewell/trace-mapping` (MIT) and the `@jridgewell/sourcemap-codec` (MIT) under it: `decodeMappings` and
//   `originalPosition` read a map as they do (same segments, same lookup, malformed input included; the tests compare),
//   into two typed arrays instead of an array per segment (P4-14).
// No `sentry-cli`, Sentry server/Relay, Bugsink or PostHog `ee/` source was read (A12). Web APIs only (WebCrypto).
import type { Frame, TelemetryEvent } from "./event.ts";
import { withoutDigitHash, withoutPrefix } from "./fingerprint.ts";
import { cutText, hex, safeText } from "./normalize.ts";
import { FILTERED, keyMarker } from "./scrub.ts";

/** Mue-side caps for uploads and symbolication (plan "Edge limits"). Policy can lower the per-release ones. */
export const SOURCEMAP_LIMITS = {
  gzipBytes: 8 * 1024 * 1024,
  mapBytes: 16 * 1024 * 1024,
  sources: 5000,
  names: 200_000,
  /** Characters per `sources[i]` and `names[i]`: every frame runs `sourceName`'s rules over its path (P3-36). Maps
   *  stored before the limit are not re-checked. */
  entryChars: 1024,
  name: 300,
  /** Frames symbolicated per event, innermost first from the primary (last) exception backwards: the rest stay as sent. */
  frames: 30,
  /** Context only for the innermost in-app frames, per event, in the same order. */
  contextFrames: 10,
  contextLines: 5,
  lineChars: 300,
  /** Private-key markers read per source: past it the source is refused a context, every line of it `[Filtered]`. */
  keyMarks: 1000,
  /** One walk outward to a frame's enclosing function stops after this many unnamed blocks, or code braces read. */
  walkBlocks: 20,
  walkBraces: 5000,
  /** Distinct debug IDs or names looked up per project per ingest batch. */
  lookupsPerBatch: 100,
  /** Stored rows read per (project, name) lookup, newest first: the one of the event's release, or the only one. */
  rowsPerName: 20,
  /** Parsed maps kept per process, in estimated memory (`ParsedMap.bytes`). An upload whose estimate (`mapCost`, with
   *  what symbolication can add) is over half of it is refused `too_large`, so any two maps stay warm together: about
   *  4.7 MB of map text for a Vite app (Mue's own web map, 4.7 MB, estimates 96 % of the half). */
  cacheBytes: 96 * 1024 * 1024,
} as const;

/** `bad_source`: a map resolved the frame to no source or an impossible position (P3-55, P3-57), apart from `no_map`. */
export type SymStatus = "ok" | "partial" | "no_map" | "bad_source" | "budget" | "error";
/** Why an upload is refused (a named problem, counted in `ingest_drops` under category `sourcemap`). */
export type UploadProblem = "too_large" | "bad_map" | "bad_name" | "bad_debug_id" | "debug_id_mismatch" | "debug_id_conflict" | "release_cap" | "storage_cap" | "rate_limited";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A debug ID as a lower-case dashed UUID: Bun writes 32 hex characters, rolldown a dashed UUID (either case). */
export function normalizeDebugId(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 64) return null;
  const s = v.trim().toLowerCase();
  if (UUID.test(s)) return s;
  // Some writers append an age (`-0`) to a UUID; the UUID part is the ID.
  const h = s.replace(/-/g, "");
  if (!/^[0-9a-f]{32}(?:[0-9a-f]{1,8})?$/.test(h)) return null;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The `//# debugId=` comment a bundler wrote at the end of a minified file, normalised; null when none. */
export function jsDebugId(js: string): string | null {
  const tail = js.slice(-4096);
  const all = [...tail.matchAll(/\/\/[#@] debugId=([0-9A-Za-z-]{32,44})\s*$/gm)];
  return all.length ? normalizeDebugId(all[all.length - 1]![1]) : null;
}

/** A debug ID for a file that names none: a UUID from the SHA-256 of its bytes, so the same bytes get the same ID. */
export async function derivedDebugId(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return normalizeDebugId(hex(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>)).slice(0, 32))!;
}

/** SHA-256 as hex. */
export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return hex(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));
}

const NAME = /^[A-Za-z0-9._~/@+-]{1,300}$/;

/** An artifact's name: the minified file's path relative to the upload directory. Text only, never a filesystem path. */
export function validName(name: unknown): name is string {
  return typeof name === "string" && NAME.test(name) && !name.startsWith("/") && !name.split("/").some((s) => s === ".." || s === "." || s === "");
}

export interface RawMap {
  version: 3;
  mappings: string;
  sources: (string | null)[];
  names?: string[];
  sourcesContent?: (string | null)[];
  sourceRoot?: string;
  file?: string;
  debugId?: string;
}

/**
 * A map's JSON text checked against the format and the caps; `debugId` is the map's own (`debugId`, else the older
 * `debug_id`), normalised, or null. Never throws.
 */
export function validateMap(text: string): { ok: true; map: RawMap; debugId: string | null } | { ok: false; problem: UploadProblem; detail: string } {
  if (text.length > SOURCEMAP_LIMITS.mapBytes) return { ok: false, problem: "too_large", detail: `a map is at most ${SOURCEMAP_LIMITS.mapBytes} bytes` };
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return { ok: false, problem: "bad_map", detail: "the map is not JSON" };
  }
  if (!m || typeof m !== "object" || Array.isArray(m)) return { ok: false, problem: "bad_map", detail: "the map is not an object" };
  const o = m as Record<string, unknown>;
  if (o["version"] !== 3) return { ok: false, problem: "bad_map", detail: "only version 3 maps" };
  if ("sections" in o) return { ok: false, problem: "bad_map", detail: "index maps (sections) are not supported" };
  if (typeof o["mappings"] !== "string") return { ok: false, problem: "bad_map", detail: "mappings is not a string" };
  const sources = o["sources"];
  if (!Array.isArray(sources) || sources.some((s) => s !== null && typeof s !== "string")) return { ok: false, problem: "bad_map", detail: "sources is not a list of strings" };
  if (sources.length > SOURCEMAP_LIMITS.sources) return { ok: false, problem: "bad_map", detail: `at most ${SOURCEMAP_LIMITS.sources} sources` };
  if (sources.some((s) => s !== null && s.length > SOURCEMAP_LIMITS.entryChars)) return { ok: false, problem: "bad_map", detail: `a source is at most ${SOURCEMAP_LIMITS.entryChars} characters` };
  const root = o["sourceRoot"];
  if (root != null && (typeof root !== "string" || root.length > SOURCEMAP_LIMITS.entryChars)) return { ok: false, problem: "bad_map", detail: `sourceRoot is a string of at most ${SOURCEMAP_LIMITS.entryChars} characters` };
  const names = o["names"];
  if (names !== undefined && (!Array.isArray(names) || names.some((s) => typeof s !== "string"))) return { ok: false, problem: "bad_map", detail: "names is not a list of strings" };
  if (Array.isArray(names) && names.length > SOURCEMAP_LIMITS.names) return { ok: false, problem: "bad_map", detail: `at most ${SOURCEMAP_LIMITS.names} names` };
  if (Array.isArray(names) && names.some((s: string) => s.length > SOURCEMAP_LIMITS.entryChars)) return { ok: false, problem: "bad_map", detail: `a name is at most ${SOURCEMAP_LIMITS.entryChars} characters` };
  const content = o["sourcesContent"];
  if (content !== undefined && (!Array.isArray(content) || content.some((s) => s !== null && typeof s !== "string"))) return { ok: false, problem: "bad_map", detail: "sourcesContent is not a list of strings" };
  const declared = o["debugId"] ?? o["debug_id"];
  const debugId = declared === undefined ? null : normalizeDebugId(declared);
  if (declared !== undefined && !debugId) return { ok: false, problem: "bad_debug_id", detail: "the map's debugId is not a UUID" };
  const cost = mapCost(text.length, o as unknown as RawMap);
  const most = SOURCEMAP_LIMITS.cacheBytes / 2;
  if (cost.parsed + cost.growth > most) {
    const mb = (n: number) => `${Math.ceil(n / 2 ** 20)} MB`;
    return { ok: false, problem: "too_large", detail: `the map would hold an estimated ${mb(cost.parsed + cost.growth)} parsed; at most ${mb(most)} (half the map cache), so split the bundle into smaller chunks` };
  }
  return { ok: true, map: o as unknown as RawMap, debugId };
}

/** URL schemes whose files a name may match (P3-63): any other (`chrome-extension:`, `moz-extension:`, `webpack:`) never. */
const NAME_SCHEMES = new Set(["http", "https", "file", "app"]);

/**
 * The one name rule (ADR 0018 "P4", C6): the names an uploaded minified file may have for a frame's file, longest first.
 * The file is a URL with scheme http, https, file or app, or a bare path; its path, without origin, query or fragment,
 * is cut into segments, and each name is a run of its trailing segments, segment-aligned (`static/assets/index-1a2b.js`,
 * `assets/index-1a2b.js`). A name with no directory (`main.js`, `index-1a2b.js`) is a candidate only when it is the
 * whole path, a file served at the root (P3-49, P3-59, P3-64): content-hashed or not. A segment that is not a valid name
 * part ends the run, so it never makes a shorter suffix stand for the whole path. The caller takes the longest stored
 * name; the upload names the file relative to its build directory, so a bundle served under a prefix needs the upload
 * run from the served directory's parent (or a Debug ID).
 */
export function nameCandidates(file: string): string[] {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(file)?.[1]?.toLowerCase();
  if (scheme !== undefined && !NAME_SCHEMES.has(scheme)) return [];
  const path = file.replace(/^[a-z][a-z0-9+.-]*:(?:\/\/[^/]*)?/i, "").replace(/[?#].*$/s, "");
  if (!/\.(m?js|cjs)$/.test(path)) return [];
  const parts = path.split("/").filter((s) => s && s !== "." && s !== "..");
  const out: string[] = [];
  // Shortest first, at most 8 names however long the path is (an event's own text).
  for (let i = parts.length - 1; i >= 0 && out.length < 8; i--) {
    const n = parts.slice(i).join("/");
    if (!validName(n)) break;
    if (i < parts.length - 1 || parts.length === 1) out.unshift(n);
  }
  return out;
}

/** `debug_meta.images[]` of type `sourcemap` as code file → debug ID (what `@sentry/core` sends from `_debugIds`). */
export function debugIdsByFile(debugMeta: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const images = debugMeta && typeof debugMeta === "object" ? (debugMeta as { images?: unknown }).images : undefined;
  if (!Array.isArray(images)) return out;
  for (const im of images.slice(0, 200)) {
    if (!im || typeof im !== "object") continue;
    const { type, code_file, debug_id } = im as Record<string, unknown>;
    const id = normalizeDebugId(debug_id);
    if (type === "sourcemap" && typeof code_file === "string" && id) out.set(code_file, id);
  }
  return out;
}

/** The file a frame names: the URL the runtime reported. */
const fileOf = (f: Frame): string => f.abs_path ?? f.filename ?? "";
/** Frames a map could resolve: a script file with a position. */
const mappable = (f: Frame): boolean => !!f.lineno && /\.(m?js|cjs)([?#].*)?$/s.test(fileOf(f));

/** How one frame is looked up: by the debug ID the event names for its file, else by its file's name candidates (longest first). */
export interface FrameRef {
  debugId: string | null;
  names: string[];
}

export function frameRef(f: Frame, ids: Map<string, string>): FrameRef | null {
  if (!mappable(f)) return null;
  const file = fileOf(f);
  const id = normalizeDebugId(f.debug_id) ?? ids.get(file) ?? null;
  return { debugId: id, names: id ? [] : nameCandidates(file) };
}

/**
 * Per exception (same order as `exception.values`), the index of its first frame symbolication looks at: one budget of
 * `SOURCEMAP_LIMITS.frames` per event, spent innermost first from the primary (last) exception backwards. An exception
 * the budget does not reach gets its frame count (none looked at).
 */
export function firstLooked(e: TelemetryEvent): number[] {
  const xs = e.exception?.values ?? [];
  const out = new Array<number>(xs.length);
  let left: number = SOURCEMAP_LIMITS.frames;
  for (let j = xs.length - 1; j >= 0; j--) {
    const n = xs[j]!.stacktrace?.frames?.length ?? 0;
    const take = Math.min(n, left);
    out[j] = n - take;
    left -= take;
  }
  return out;
}

/** The frames symbolication looks at (`firstLooked`), outermost exception first. */
export function lookedAt(e: TelemetryEvent): Frame[] {
  const first = firstLooked(e);
  return (e.exception?.values ?? []).flatMap((x, j) => (x.stacktrace?.frames ?? []).slice(first[j]!));
}

/** What an event asks to be looked up: distinct debug IDs and names, of the frames `symbolicate` looks at. */
export function eventRefs(e: TelemetryEvent): { debugIds: string[]; names: string[] } {
  const ids = debugIdsByFile(e.debug_meta);
  const debugIds = new Set<string>();
  const names = new Set<string>();
  for (const f of lookedAt(e)) {
    const r = frameRef(f, ids);
    if (!r) continue;
    if (r.debugId) debugIds.add(r.debugId);
    for (const n of r.names) names.add(n);
  }
  return { debugIds: [...debugIds], names: [...names] };
}

/** A map's `mappings`, decoded. */
export interface Segments {
  /** Per generated line, its first segment (one entry past the last line: how many segments there are). */
  lines: Int32Array;
  /** `SEG` numbers a segment: generated column, source index (`NO_SOURCE` for a segment of one field), original line and column (0-based), name index (-1: none). */
  at: Int32Array;
}

const SEG = 5;
const NO_SOURCE = 2 ** 31 - 1;
const BASE64 = new Uint8Array(128);
for (const [i, c] of [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].entries()) BASE64[c.charCodeAt(0)] = i;

/**
 * `mappings` decoded as sourcemap-codec's `decode` does, step for step (a stored map can be malformed), without an object
 * per segment: Mue's own web map has 195k, and the arrays trace-mapping made of them were most of what a parse left to
 * the garbage collector (P4-14). A sum past 32 bits stops at the limit: it is no position in any source either way.
 */
export function decodeMappings(m: string): Segments {
  let commas = 0;
  let semis = 0;
  for (let i = 0; i < m.length; i++) {
    const c = m.charCodeAt(i);
    if (c === 44) commas++;
    else if (c === 59) semis++;
  }
  const lines = new Int32Array(semis + 2);
  let at = new Int32Array(SEG * (commas + semis + 1));
  /** Each field's running sum: the generated column's starts again on every line. */
  const sum = new Float64Array(SEG);
  let n = 0;
  let pos = 0;
  for (let l = 0; l <= semis; l++) {
    const next = m.indexOf(";", pos);
    const end = next < 0 ? m.length : next;
    lines[l] = n;
    sum[0] = 0;
    let sorted = true;
    while (pos < end) {
      // Fields that run on with no comma between segments: more of them than commas.
      if (SEG * n === at.length) {
        const more = new Int32Array(2 * at.length);
        more.set(at);
        at = more;
      }
      const o = SEG * n++;
      at[o + 1] = NO_SOURCE;
      at[o + 4] = -1;
      for (let field = 0; field < SEG; field++) {
        // A segment has 1, 4 or 5 fields.
        if ((field === 1 || field === 4) && (pos >= end || m.charCodeAt(pos) === 44)) break;
        let value = 0;
        let shift = 0;
        let digit = 0;
        do {
          const c = m.charCodeAt(pos++);
          digit = c < 128 ? BASE64[c]! : 0;
          value |= (digit & 31) << shift;
          shift += 5;
        } while (digit & 32);
        const delta = value & 1 ? -(2 ** 31) | -(value >>> 1) : value >>> 1;
        if (field === 0 && delta < 0) sorted = false;
        sum[field]! += delta;
        at[o + field] = Math.max(-(2 ** 31), Math.min(NO_SOURCE - 1, sum[field]!));
      }
      pos++;
    }
    if (!sorted) {
      const from = lines[l]!;
      const was = at.slice(SEG * from, SEG * n);
      const order = Int32Array.from({ length: n - from }, (_, i) => i).sort((a, b) => was[SEG * a]! - was[SEG * b]! || a - b);
      for (let i = 0; i < order.length; i++) at.set(was.subarray(SEG * order[i]!, SEG * (order[i]! + 1)), SEG * (from + i));
    }
    pos = end + 1;
  }
  lines[semis + 1] = n;
  return { lines, at };
}

/**
 * Where a generated position (line from 1, column from 0) comes from, as trace-mapping answers it: the first segment of
 * the run at exactly `column`, else the last one before it. Null when the line has none, or that one names no source. One
 * halving search, however long a run is.
 */
export function originalPosition({ lines, at }: Segments, line: number, column: number): { source: number; line: number; column: number; name: number } | null {
  if (line >= lines.length) return null;
  const first = lines[line - 1]!;
  const end = lines[line]!;
  let lo = first;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at[SEG * mid]! < column) lo = mid + 1;
    else hi = mid;
  }
  if (lo === end || at[SEG * lo] !== column) lo--;
  const o = SEG * lo;
  return lo < first || at[o + 1] === NO_SOURCE ? null : { source: at[o + 1]!, line: at[o + 2]! + 1, column: at[o + 3]!, name: at[o + 4]! };
}

/**
 * A parsed map: its decoded segments, its estimated memory (the cache's cost) and, per source, built on first use: its
 * line start offsets, its code braces, its private-key markers, and the function name found per line.
 */
export interface ParsedMap {
  debugId: string;
  /** The blob it was parsed from: a row revived under the same debug ID (`delete`, then a new upload) names another. */
  fileKey: string;
  /** Estimated bytes held (`parseMap`), plus what `offsets`, `braces`, `keys` and `fns` add as they grow. */
  bytes: number;
  segments: Segments;
  names: string[];
  sources: (string | null)[];
  content: (string | null)[];
  offsets: Map<number, Int32Array>;
  /** Per source, its code braces (`codeBraces`), and the function name each `{` opens, as found. */
  braces: Map<number, { code: Code; heads: Map<number, string | null> }>;
  /** Per source, its private-key markers (`keyMarks`). */
  keys: Map<number, Int32Array>;
  /** Function name per (source index, code braces before the position), as `functionKey` keys it. */
  fns: Map<number, string | null>;
}

/**
 * The cost estimate, measured on Bun 1.3 with Mue's own Vite maps (1.7 and 4.9 MB, decoded, kept after a full GC) when
 * trace-mapping's arrays held the segments: a parsed map holds 4–7× its text (the text and its strings stay, two bytes a character once any is past Latin-1) and
 * decoding adds ~56–95 bytes per mapping segment. The 4.9 MB map: 31 MB resident / 51 MB heap, estimated 45 MB; the
 * 1.7 MB one: 15–17 MB, estimated 18 MB. Since `Segments` (P4-14) the larger one holds about 10 MB, so this over-estimates
 * by some 4 times. That only costs hits; it is kept because a lower estimate also raises the upload limit (`validateMap`).
 */
const TEXT_FACTOR = 6;
const SEGMENT_BYTES = 80;
/** Bytes per memoised name (a `Map` entry), for the cost estimate. */
const ENTRY_BYTES = 48;

/**
 * A map's estimated memory: `parsed` once decoded (what `parseMap` charges), and `growth`, the most symbolication can add
 * (per source: its line offsets, its private-key markers, its code braces, its parentheses, a memoised name per brace and a classified head per `{`;
 * braces and parentheses are counted in strings and code alike, which only over-counts).
 */
export function mapCost(textLength: number, raw: RawMap): { parsed: number; growth: number } {
  // Segments are separated by `,` (same line) and `;` (next line): counting both over-counts empty lines, which is safe.
  let segments = 1;
  const m = raw.mappings;
  for (let i = 0; i < m.length; i++) {
    const c = m.charCodeAt(i);
    if (c === 44 || c === 59) segments++;
  }
  let growth = 0;
  for (const src of raw.sourcesContent ?? []) {
    if (typeof src !== "string") continue;
    let lines = 1;
    let braces = 0;
    let parens = 0;
    for (let i = 0; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c === 10) lines++;
      else if (c === 123 || c === 125) braces++;
      else if (c === 40 || c === 41) parens++;
    }
    growth += 4 * (lines + 2) + ENTRY_BYTES + (4 + 2 * ENTRY_BYTES) * braces + 4 * parens + keyMarks(src).byteLength;
  }
  return { parsed: TEXT_FACTOR * textLength + SEGMENT_BYTES * segments, growth };
}

/** Parses a stored map. Throws on a text that is no map (the caller counts `error`). */
export function parseMap(text: string, debugId: string, fileKey: string): ParsedMap {
  const raw = JSON.parse(text) as RawMap;
  if (typeof raw.mappings !== "string" || !Array.isArray(raw.sources)) throw new Error("not a source map");
  // Only these fields are read: `validateMap` lets unknown keys through (P3-48). `sourceRoot` is left out too (P3-40): maps
  // stored before the upload cap could carry any length, and display uses the raw `sources`.
  // Growth is charged as it happens (`MapCache.settle`), not up front.
  const bytes = mapCost(text.length, { ...raw, sourcesContent: [] }).parsed;
  return { debugId, fileKey, bytes, segments: decodeMappings(raw.mappings), names: raw.names ?? [], sources: raw.sources, content: raw.sourcesContent ?? [], offsets: new Map(), braces: new Map(), keys: new Map(), fns: new Map() };
}

/**
 * Parsed maps per process, least recently used out first past `maxBytes` of estimated memory (`ParsedMap.bytes`, which
 * grows as symbolication builds a source's offsets and braces: `settle` charges the growth). Keys are (project, debug ID),
 * which are not content: a debug ID is the uploader's word and `delete` then a new upload revives the row with other
 * bytes, so the caller takes an entry only when its `fileKey` is the row's (P3-35). `admit` budgets parses per (project, minute): a public key holder can
 * name old maps to force parses, which block the event loop (P2's B12b lesson).
 */
export class MapCache {
  private entries = new Map<string, ParsedMap>();
  /** What each entry was last charged (its `bytes` then). */
  private charged = new Map<string, number>();
  private size = 0;
  private minute = -1;
  private parses = new Map<string, number>();
  /** Keys used since the leader last took them (it stamps `last_used_at`, off the ingest path). */
  readonly used = new Set<string>();

  constructor(
    readonly maxBytes: number = SOURCEMAP_LIMITS.cacheBytes,
    private readonly now: () => number = Date.now,
  ) {}

  get bytes(): number {
    return this.size;
  }

  get(project: string, debugId: string): ParsedMap | undefined {
    const k = `${project}\n${debugId}`;
    const m = this.entries.get(k);
    if (m) {
      this.entries.delete(k);
      this.entries.set(k, m);
      this.used.add(k);
    }
    return m;
  }

  /** One cold parse for the project this minute, when its budget has room. */
  admit(project: string, perMinute: number): boolean {
    const minute = Math.floor(this.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.parses.clear();
    }
    const n = this.parses.get(project) ?? 0;
    if (n >= perMinute) return false;
    this.parses.set(project, n + 1);
    return true;
  }

  put(project: string, m: ParsedMap): void {
    const k = `${project}\n${m.debugId}`;
    if (this.entries.has(k)) this.drop(k);
    this.used.add(k);
    // A map larger than the whole cache is used once and not kept.
    if (m.bytes > this.maxBytes) return;
    this.entries.set(k, m);
    this.charged.set(k, m.bytes);
    this.size += m.bytes;
    this.settle();
  }

  /** Charges what the kept maps grew by since last charged, then evicts least recently used past `maxBytes`. */
  settle(): void {
    for (const [k, m] of this.entries) {
      this.size += m.bytes - this.charged.get(k)!;
      this.charged.set(k, m.bytes);
    }
    for (const k of this.entries.keys()) {
      if (this.size <= this.maxBytes) break;
      this.drop(k);
    }
  }

  private drop(k: string): void {
    this.size -= this.charged.get(k)!;
    this.entries.delete(k);
    this.charged.delete(k);
  }

  /** The keys used since the last call, cleared. */
  takeUsed(): { project: string; debugId: string }[] {
    const out = [...this.used].map((k) => {
      const [project, debugId] = k.split("\n");
      return { project: project!, debugId: debugId! };
    });
    this.used.clear();
    return out;
  }
}

/** A map source's path as a display name: scheme prefixes (`webpack://`, `file://`) and `./` / `../` dropped. */
export function sourceName(s: string): string {
  const t = s.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:\/|[^/]*\/)?/i, "").replace(/^(?:\.{1,2}\/)+/, "").replace(/^\/+/, "");
  return withoutDigitHash(withoutPrefix(t || s));
}

/** Words a regex literal may follow; after any other word a `/` divides. */
const BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await", "instanceof", "default"]);

/**
 * Whether a `/` whose last code before it ends at `p` opens a regex literal. After `)`, `}` or `>` it says no: a regex
 * there is a statement of its own, and JSX text and closing tags are common.
 */
function regexStarts(src: string, p: number): boolean {
  if (!p) return true;
  const c = src[p - 1]!;
  const d = src[p - 2] ?? "";
  if (c === ">") return d === "=";
  // `a++ / b` and TypeScript's `a! / b` divide.
  if (c === "+" || c === "-") return d !== c;
  if (c === "!") return !(isWord(d.charCodeAt(0)) || d === ")" || d === "]");
  if ("(,=:[&|?{;*%~^".includes(c)) return true;
  let w = p;
  while (w > 0 && p - w < 12 && (isWord(src.charCodeAt(w - 1)) || src[w - 1] === ".")) w--;
  return BEFORE_REGEX.has(src.slice(w, p));
}

/** Marks code (1) vs string, template text, regex and comment (0), so a brace in a string never counts as a block. */
function codeMask(src: string): Uint8Array {
  const mask = new Uint8Array(src.length).fill(1);
  // Template nesting: each entry is the brace depth at which a `${` opened inside a template.
  const tpl: number[] = [];
  let depth = 0;
  let i = 0;
  /** Where the last token before `i` ends, comments and white space left out. */
  let prev = 0;
  const n = src.length;
  const skipTo = (end: number) => {
    for (let k = i; k < end && k < n; k++) mask[k] = 0;
    i = end;
  };
  const template = () => {
    // From just after a backtick (or a closing `}` of `${`): text until `` ` `` or `${`.
    let k = i;
    while (k < n && src[k] !== "`" && !(src[k] === "$" && src[k + 1] === "{")) k += src[k] === "\\" ? 2 : 1;
    skipTo(Math.min(n, k + (src[k] === "`" ? 1 : 0)));
    if (src[k] === "$") {
      mask[k] = 0;
      mask[k + 1] = 0;
      i = k + 2;
      tpl.push(depth);
      depth++;
    }
  };
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") {
      const e = src.indexOf("\n", i);
      skipTo(e < 0 ? n : e);
    } else if (c === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      skipTo(e < 0 ? n : e + 2);
    } else if (c === "/" && regexStarts(src, prev)) {
      // To its closing `/` (one in `[…]` is not it) or the end of the line, so each character is read once.
      let k = i + 1;
      let set = false;
      while (k < n && src[k] !== "\n" && (set || src[k] !== "/")) {
        if (src[k] === "[") set = true;
        else if (src[k] === "]") set = false;
        k += src[k] === "\\" ? 2 : 1;
      }
      skipTo(src[k] === "/" ? k + 1 : k);
      prev = i;
    } else if (c === "'" || c === '"') {
      let k = i + 1;
      while (k < n && src[k] !== c && src[k] !== "\n") k += src[k] === "\\" ? 2 : 1;
      skipTo(k + 1);
      prev = i;
    } else if (c === "`") {
      mask[i] = 0;
      i++;
      template();
      prev = i;
    } else if (c === "{") {
      depth++;
      i++;
      prev = i;
    } else if (c === "}") {
      depth--;
      if (tpl.length && tpl[tpl.length - 1] === depth) {
        tpl.pop();
        mask[i] = 0;
        i++;
        template();
      } else i++;
      prev = i;
    } else {
      i++;
      if (c! > " ") prev = i;
    }
  }
  return mask;
}

/** What the walk to a function reads of a source, both ascending. */
export interface Code {
  /** Its code braces: `{` and `}` outside strings, templates, regexes and comments. */
  at: Int32Array;
  /** Its parentheses inside those, which `blockName` must not pair. */
  hidden: Int32Array;
}

/** `src`'s code braces and hidden parentheses. */
export function codeBraces(src: string): Code {
  const mask = codeMask(src);
  let n = 0;
  let h = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if ((c === 123 || c === 125) && mask[i]) n++;
    else if ((c === 40 || c === 41) && !mask[i]) h++;
  }
  const at = new Int32Array(n);
  const hidden = new Int32Array(h);
  for (let i = 0, k = 0, j = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if ((c === 123 || c === 125) && mask[i]) at[k++] = i;
    else if ((c === 40 || c === 41) && !mask[i]) hidden[j++] = i;
  }
  return { at, hidden };
}

/** Words that come before `(…) {` and name no function. */
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "function", "return", "else", "do", "try", "finally", "constructor", "await", "case"]);
/** A character of a name, `#` for a private one's; past ASCII all count, so `café` is never shown as `caf`. */
const isWord = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c === 35 || c > 127;

/** How many of `braces` (ascending positions) lie before `offset`. */
export function bracesBefore(braces: Int32Array, offset: number): number {
  let lo = 0;
  let hi = braces.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (braces[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The name of the function whose body holds `offset` in `src`: the innermost enclosing block that is a function body
 * (declaration, method, or a function / arrow bound to a name). An anonymous function's body yields its binding's name
 * when it has one, else the search goes on outward. Null when none is found within 50k characters of the last code
 * brace before `offset`, the `walkBlocks` innermost enclosing blocks or `walkBraces` braces (`SOURCEMAP_LIMITS`): each
 * frame at a new position walks, so a small map of nothing but braces must not make a walk long. `code` is
 * `codeBraces(src)`: the walk visits only braces, so the answer depends only on how many lie before `offset`
 * (`bracesBefore`), which is what `functionAt` memoises on.
 */
export function enclosingFunction(src: string, offset: number, code: Code, heads?: Map<number, string | null>): string | null {
  const braces = code.at;
  const lo = bracesBefore(braces, Math.min(offset, src.length));
  if (!lo) return null;
  let depth = 0;
  let blocks = 0;
  const stop = Math.max(0, braces[lo - 1]! - 50_000);
  const first = Math.max(0, lo - SOURCEMAP_LIMITS.walkBraces);
  for (let b = lo - 1; b >= first && braces[b]! >= stop; b--) {
    const i = braces[b]!;
    if (src.charCodeAt(i) === 125) depth++;
    else {
      if (depth > 0) {
        depth--;
        continue;
      }
      let name = heads?.get(i);
      if (name === undefined) {
        name = blockName(src, i, code.hidden);
        heads?.set(i, name);
      }
      if (name !== null) return name;
      if (++blocks === SOURCEMAP_LIMITS.walkBlocks) return null;
    }
  }
  return null;
}

/** Characters of a header `blockName` reads before its `{`. */
const HEAD_CHARS = 400;
/** Where a method's name may start on its line: after one of these characters or words. */
const BEFORE_METHOD = "{};,)";
const MODIFIERS = new Set(["async", "static", "get", "set", "public", "private", "protected", "readonly", "override"]);

/**
 * The function a block opening at `i` is the body of, by the text before it; null for a block, an unnamed function or a
 * header it cannot read (no name is better than a wrong one). It reads the header backwards from the `{`: return type,
 * parameters, type parameters, then the name right there, so a comment or a property further back never gives the name.
 * Each step is one pass over at most `HEAD_CHARS` characters: the source is an upload's text, so nothing backtracks.
 */
function blockName(src: string, i: number, hidden: Int32Array): string | null {
  const lo = Math.max(0, i - HEAD_CHARS);
  let p = i;
  /** Back over white space, block comments and lines that are only a `//` comment; true when a line break was among it. */
  const space = (): boolean => {
    let broke = false;
    let lineEnd = false;
    while (p > lo) {
      const c = src[p - 1]!;
      if (c <= " ") {
        if (c === "\n") broke = lineEnd = true;
        p--;
      } else if (c === "/" && src[p - 2] === "*") {
        p = lo + Math.max(0, src.slice(lo, p - 2).lastIndexOf("/*"));
        lineEnd = false;
      } else {
        if (!lineEnd) break;
        let at = p;
        while (at > lo && src[at - 1] !== "\n") at--;
        while (src[at] === " " || src[at] === "\t") at++;
        if (src[at] !== "/" || src[at + 1] !== "/") break;
        p = at;
        lineEnd = false;
      }
    }
    return broke;
  };
  /** The word that ends at `p`, `p` moved to its start; empty when there is none or the header is cut inside it. */
  const word = (): string => {
    space();
    const end = p;
    while (p > lo && isWord(src.charCodeAt(p - 1))) p--;
    return p === lo && lo > 0 ? "" : src.slice(p, end);
  };
  /** From just after `close` to its `open`, parentheses in strings and comments left out; false (`p` unchanged) when the header does not hold it. */
  const group = (open: string, close: string): boolean => {
    let depth = 0;
    let h = bracesBefore(hidden, p) - 1;
    for (let k = p - 1; k >= lo; k--) {
      const c = src[k];
      if (hidden[h] === k) h--;
      else if (c === close && !(c === ">" && src[k - 1] === "=")) depth++;
      else if (c === open && --depth === 0) {
        p = k;
        return true;
      }
    }
    return false;
  };
  /** Back over a type annotation on one line: to the nearest `:` outside brackets that follows what `after` takes. */
  const type = (after: (c: string) => boolean) => {
    /** The brackets open here (from the right), each as its opener: one that does not match is no type's (`a > b`). */
    const open: string[] = [];
    for (let k = p - 1; k >= lo; k--) {
      const c = src[k]!;
      if (c === ")" || c === "]" || c === "}" || (c === ">" && src[k - 1] !== "=")) open.push(c === ")" ? "(" : c === "]" ? "[" : c === "}" ? "{" : "<");
      else if (c === "(" || c === "[" || c === "{" || c === "<") {
        if (open.pop() !== c) return;
      } else if (!open.length) {
        if (c === ":") {
          let at = k;
          while (at > lo && src[at - 1]! <= " ") at--;
          if (at > lo && after(src[at - 1]!)) {
            p = k;
            return;
          }
        }
        if (c === ";" || c === "," || c === "\n" || (c === "=" && src[k + 1] !== ">")) return;
      }
    }
  };
  /** The name a function that starts at `p` is bound to: `name: …` in an object, or `name = …`. */
  const binding = (): string | null => {
    const at = p;
    if (word() !== "async") p = at;
    space();
    if (src[p - 1] === ":") {
      p--;
      // A property's `:` is on its name's line; a ternary's is often on the next.
      if (src[p - 1]! <= " ") return null;
      const n = word();
      space();
      return n && !/^\d/.test(n) && (p === lo || src[p - 1] === "{" || src[p - 1] === ",") ? n : null;
    }
    if (src[p - 1] !== "=" || "=!<>".includes(src[p - 2] ?? "=")) return null;
    p--;
    space();
    type((c) => c === "?" || c === "!" || isWord(c.charCodeAt(0)));
    if (src[p - 1] === "?" || src[p - 1] === "!") p--;
    const n = word();
    if (!n || /^\d/.test(n) || n === "default" || src[p - 1] === ".") return null;
    // `case a: b = () => {` and `x ? a : b = () => {`: `a` was no typed name.
    space();
    return src[p - 1] === "?" || word() === "case" ? null : n;
  };

  space();
  const arrow = src[p - 1] === ">" && src[p - 2] === "=";
  if (arrow) {
    p -= 2;
    space();
  }
  if (src[p - 1] !== ")") {
    // A return type (`): Promise<void> {`), else an arrow's one bare parameter.
    const at = p;
    type((c) => c === ")");
    if (p < at) space();
    else if (!arrow || !word()) return null;
  }
  if (src[p - 1] === ")" && !group("(", ")")) return null;
  space();
  if (src[p - 1] === ">" && src[p - 2] !== "=") group("<", ">");
  if (arrow) return binding();
  const n = word();
  if (n === "function") return binding();
  let broke = space();
  if (src[p - 1] === "*") p--;
  const at = p;
  if (word() === "function") return n || binding();
  p = at;
  if (!n || /^\d/.test(n) || KEYWORDS.has(n)) return null;
  // A method: at the start of a line or of a member, else a call (`case f(x): {`, `class A extends f(B) {`, JSX text).
  broke = space() || broke;
  const c = src[p - 1];
  if (p === lo || BEFORE_METHOD.includes(c!) || (broke && (isWord(c!.charCodeAt(0)) || "]'\"`".includes(c!)))) return n;
  return MODIFIERS.has(word()) ? n : null;
}

/** A symbolicated frame: original file / line / column / function, with context lines for the innermost in-app ones. */
export interface SymFrame {
  filename: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  /** The minified frame resolved, `file:line:col`, for `--raw` and arm 1 views. */
  raw?: string;
  pre_context?: string[];
  context_line?: string;
  post_context?: string[];
  /** False when this frame could not be mapped: it is the raw frame as sent. */
  mapped: boolean;
}

/** Per exception (same order as `exception.values`), its frames, innermost last. */
export type FramesSym = { frames: SymFrame[] }[];

export type Resolve = (f: Frame, ref: FrameRef) => ParsedMap | "no_map" | "budget" | "error";

/** The largest original line or column a frame may map to (VLQ deltas sum to anything; no source is this long). */
const MAX_POSITION = 10_000_000;

/**
 * A map-derived string as Postgres can keep it, at most `max` units (`safeText`: `cutText`'s NUL / lone-surrogate / pair
 * rules, and a secret the cut splits dropped, as for every stored event string). `safeText` cleans the whole string it
 * is given, so a string is first bounded to `4 × max` units: the cost is O(max), however long it is. When NULs fill the
 * bound so its cleaned text is at most two characters past `2 × max` (what `safeText` reads there to see a split token or
 * card go on), it could not tell the string goes on (it would keep a secret's start the cut split, P3-30), and cleaning
 * it whole is O(line) again (P3-34): it is `[Filtered]`.
 */
const cut = (s: string, max: number = SOURCEMAP_LIMITS.lineChars) => {
  const head = s.length > 4 * max ? s.slice(0, 4 * max) : s;
  if (head !== s && cutText(head, head.length).length < 2 * max + 2) return FILTERED;
  return safeText(head, max);
};

/** Where each line of source `idx` starts (one entry past the last line: the source's length + 1). */
function lineOffsets(pm: ParsedMap, idx: number, src: string): Int32Array {
  let off = pm.offsets.get(idx);
  if (!off) {
    let n = 1;
    for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) n++;
    off = new Int32Array(n + 1);
    for (let i = src.indexOf("\n"), l = 1; i >= 0; i = src.indexOf("\n", i + 1)) off[l++] = i + 1;
    off[n] = src.length + 1;
    pm.offsets.set(idx, off);
    pm.bytes += off.byteLength;
  }
  return off;
}

const KEY_MARK = new RegExp(keyMarker("(BEGIN|END)"), "g");

/**
 * Where `src`'s private-key markers are, ascending, two numbers each: a BEGIN's start and 1, an END's end and 0. It stops
 * one marker past `SOURCEMAP_LIMITS.keyMarks`, which is how `windowLines` knows there are too many.
 */
function keyMarks(src: string): Int32Array {
  const out: number[] = [];
  for (const m of src.matchAll(KEY_MARK)) {
    m[1] === "BEGIN" ? out.push(m.index, 1) : out.push(m.index + m[0].length, 0);
    if (out.length > 2 * SOURCEMAP_LIMITS.keyMarks) break;
  }
  return Int32Array.from(out);
}

/**
 * Lines `from` to `to` (0-based, `to` excluded, fewer past the end) of source `idx`, each cut, without its line break.
 * Private keys go first, found on the raw source: a cut hides a marker, and the key's other lines then look like any
 * text. A key runs from its BEGIN to the next END; one that starts or ends outside the window runs to the window's edge.
 * The marks are found once per source (O(source), on its first window) and are at most `SOURCEMAP_LIMITS.keyMarks`; a
 * source with more is all `[Filtered]`. A line is built only as far as `cut` reads. So a window costs O(cut + that cap),
 * however long its lines are and however many markers the source holds.
 */
function windowLines(pm: ParsedMap, idx: number, src: string, from: number, to: number): string[] {
  const off = lineOffsets(pm, idx, src);
  const last = Math.min(to, off.length - 1);
  if (from >= last) return [];
  let marks = pm.keys.get(idx);
  if (!marks) {
    marks = keyMarks(src);
    pm.keys.set(idx, marks);
    pm.bytes += marks.byteLength;
  }
  if (marks.length > 2 * SOURCEMAP_LIMITS.keyMarks) return Array<string>(last - from).fill(FILTERED);
  const [start, end] = [off[from]!, off[last]! - 1];
  const keys: [number, number][] = [];
  let open = -1;
  let seen = false;
  for (let i = 0; i < marks.length && marks[i]! <= end; i += 2) {
    const at = marks[i]!;
    if (at < start) continue;
    if (marks[i + 1]) {
      if (open < 0) open = at;
    } else if (open >= 0 || !seen) {
      keys.push([open < 0 ? start : open, at]);
      open = -1;
    }
    seen = true;
  }
  if (open >= 0) keys.push([open, end]);
  // One character past what `cut` reads, so it still sees that the line goes on.
  const room = 4 * SOURCEMAP_LIMITS.lineChars + 1;
  const out: string[] = [];
  for (let l = from; l < last; l++) {
    let at = off[l]!;
    let stop = off[l + 1]! - 1;
    if (stop > at && src.charCodeAt(stop - 1) === 13) stop--;
    let s = "";
    for (const [a, b] of keys) {
      if (b <= at) continue;
      if (a >= stop || s.length >= room) break;
      s += src.slice(at, Math.min(Math.max(at, a), at + room)) + FILTERED;
      at = Math.min(b, stop);
    }
    out.push(cut(s + src.slice(at, Math.min(stop, at + room))));
  }
  return out;
}

const functionKey = (idx: number, braces: number) => idx * 2 ** 32 + braces;

/**
 * The function enclosing an original position, found once per (source, code braces before it): every position between
 * the same two braces has the same answer (`enclosingFunction`), so the memo is exact whatever order frames arrive in,
 * and a public key naming many frames costs one back-scan per distinct brace gap of a map, not one per frame; a scan
 * visits only code braces and classifies each `{` once.
 */
function functionAt(pm: ParsedMap, idx: number, line: number, column: number): string | null {
  const src = pm.content[idx];
  if (typeof src !== "string") return null;
  let b = pm.braces.get(idx);
  if (!b) {
    b = { code: codeBraces(src), heads: new Map() };
    pm.braces.set(idx, b);
    pm.bytes += b.code.at.byteLength + b.code.hidden.byteLength;
  }
  const off = lineOffsets(pm, idx, src);
  const offset = Math.min((off[Math.min(line, off.length) - 1] ?? 0) + column, src.length);
  const key = functionKey(idx, bracesBefore(b.code.at, offset));
  const known = pm.fns.get(key);
  if (known !== undefined) return known;
  const heads = b.heads.size;
  const name = enclosingFunction(src, offset, b.code, b.heads);
  pm.fns.set(key, name);
  pm.bytes += ENTRY_BYTES * (1 + b.heads.size - heads);
  return name;
}

/**
 * The event's frames mapped through the maps `resolve` finds (it never leaves the event's project; the caller looks
 * maps up only there). One budget per event: the innermost `SOURCEMAP_LIMITS.frames` frames, from the primary (last)
 * exception backwards (`firstLooked`), are looked at; frames past it (and the exceptions it does not reach) and frames
 * no map covers are kept as sent (`mapped: false`) and do not count toward `status`. `status` is null when no frame
 * looked at needed a map (a Python or unminified stack). Context lines: `contextLines` before and after, for the first
 * `SOURCEMAP_LIMITS.contextFrames` in-app frames of the event in the same order. Every map-derived string is cut as
 * Postgres can keep it (`safeText`).
 */
export function symbolicate(e: TelemetryEvent, resolve: Resolve, contextLines: number = SOURCEMAP_LIMITS.contextLines): { frames: FramesSym | null; status: SymStatus | null } {
  const ids = debugIdsByFile(e.debug_meta);
  let wanted = 0;
  let mapped = 0;
  let budget = 0;
  let error = 0;
  let badSource = 0;
  const xs = e.exception?.values ?? [];
  const out: FramesSym = new Array(xs.length);
  const firsts = firstLooked(e);
  let withContext = 0;
  // The primary exception first, and innermost last within each: walk both from the end, so the budget and the context
  // go to the innermost frames of the primary exception, then its causes.
  for (let j = xs.length - 1; j >= 0; j--) {
    const frames = xs[j]!.stacktrace?.frames ?? [];
    const sym: SymFrame[] = new Array(frames.length);
    const first = firsts[j]!;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i]!;
      const asSent: SymFrame = { filename: f.filename ?? f.abs_path ?? "?", ...(f.function ? { function: f.function } : {}), ...(f.lineno ? { lineno: f.lineno } : {}), ...(f.colno ? { colno: f.colno } : {}), ...(f.in_app !== undefined ? { in_app: f.in_app } : {}), mapped: false };
      const ref = i >= first ? frameRef(f, ids) : null;
      if (!ref) {
        sym[i] = asSent;
        continue;
      }
      wanted++;
      const pm = resolve(f, ref);
      if (pm === "budget") budget++;
      if (pm === "error") error++;
      if (typeof pm === "string") {
        sym[i] = asSent;
        continue;
      }
      if (f.lineno! < 1) {
        error++;
        sym[i] = asSent;
        continue;
      }
      const pos = originalPosition(pm.segments, f.lineno!, Math.max(0, (f.colno ?? 1) - 1));
      // A malformed map's out-of-range source index (P3-41), or a negative or huge line or column, is no position in any
      // source (P3-55). Either way the frame stays as sent, counted `bad_source` (P3-57).
      if (!pos || !(pos.source >= 0 && pos.source < pm.sources.length && pos.line >= 1 && pos.line <= MAX_POSITION && pos.column >= 0 && pos.column <= MAX_POSITION)) {
        if (pos) badSource++;
        sym[i] = asSent;
        continue;
      }
      mapped++;
      const idx = pos.source;
      const original = pm.sources[idx] ?? "";
      const filename = cut(sourceName(original), SOURCEMAP_LIMITS.name);
      const inApp = /(^|\/)node_modules\//.test(original) ? false : (f.in_app ?? true);
      const fn = functionAt(pm, idx, pos.line, pos.column) ?? pm.names[pos.name] ?? f.function;
      const s: SymFrame = { filename, ...(fn ? { function: cut(fn, SOURCEMAP_LIMITS.name) } : {}), lineno: pos.line, colno: pos.column + 1, in_app: inApp, raw: cut(`${fileOf(f)}:${f.lineno}${f.colno ? `:${f.colno}` : ""}`), mapped: true };
      const src = pm.content[idx];
      if (inApp && withContext < SOURCEMAP_LIMITS.contextFrames && contextLines > 0 && typeof src === "string") {
        const at = pos.line - 1;
        const from = Math.max(0, at - contextLines);
        const w = windowLines(pm, idx, src, from, at + 1 + contextLines);
        if (w.length > at - from) {
          withContext++;
          s.pre_context = w.slice(0, at - from);
          s.context_line = w[at - from]!;
          s.post_context = w.slice(at - from + 1);
        }
      }
      sym[i] = s;
    }
    out[j] = { frames: sym };
  }
  if (!wanted) return { frames: null, status: null };
  const status: SymStatus = mapped === wanted ? "ok" : mapped ? "partial" : budget ? "budget" : error ? "error" : badSource ? "bad_source" : "no_map";
  return { frames: mapped ? out : null, status };
}

/**
 * The event as grouping and the thread see it: each frame symbolicated where a map resolved it (the raw frames stay in
 * the stored payload). A frame resolved by a map is no longer minified, so grouping v2 can use it.
 */
export function withSymbolicated(e: TelemetryEvent, frames: FramesSym | null): TelemetryEvent {
  if (!frames || !e.exception) return e;
  return {
    ...e,
    exception: {
      values: e.exception.values.map((x, i) => {
        const fs = frames[i]?.frames;
        if (!fs || !x.stacktrace) return x;
        return {
          ...x,
          stacktrace: {
            frames: x.stacktrace.frames.map((f, j) => {
              const s = fs[j];
              if (!s?.mapped) return f;
              const out: Frame = { filename: s.filename, symbolicated: true, ...(s.lineno ? { lineno: s.lineno } : {}), ...(s.colno ? { colno: s.colno } : {}), ...(s.in_app !== undefined ? { in_app: s.in_app } : {}) };
              if (s.function) out.function = s.function;
              if (s.context_line !== undefined) Object.assign(out, { pre_context: s.pre_context, context_line: s.context_line, post_context: s.post_context });
              return out;
            }),
          },
        };
      }),
    },
  };
}
