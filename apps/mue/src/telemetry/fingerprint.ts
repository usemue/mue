// Provenance: grouping v1 is Mue's own design (plan D6, docs/adr/0018-telemetry.md): client fingerprint (with
// `{{ default }}`), else in-app frames (module or normalised file + function, no line numbers), else exception type +
// normalised value, else the normalised message. Grouping v2 (P3) keeps that order but takes only the innermost 5 in-app
// frames, so one throw site reached by two call paths is one group. The `{{ default }}` token is the one the MIT SDKs document for
// `fingerprint`. Written for Mue; no FSL (Sentry server, Relay, sentry-cli) or PolyForm (Bugsink) source was consulted
// (A12). Web APIs only (WebCrypto digest).
import type { Frame, TelemetryEvent } from "./event.ts";
import { hex, safeText } from "./normalize.ts";

/** The version new issues get. v1 hashes are still computed, so an event finds its v1 issue (plan "Grouping v2"). */
export const GROUPING_VERSION = 2;
export type GroupingVersion = 1 | 2;
/** In-app frames v2 groups by: the innermost ones, where the throw site is. */
export const V2_FRAMES = 5;

/** Variable parts of a message or value, replaced so "id 42 failed" and "id 43 failed" group together. */
export function normalizeText(s: string): string {
  return s
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?\b/g, "<ts>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b[0-9a-f]{8,}\b/gi, (m) => (/\d/.test(m) && /[a-f]/i.test(m) ? "<hex>" : m))
    .replace(/"(?:[^"\\]|\\.){0,200}"|'(?:[^'\\]|\\.){0,200}'|`(?:[^`\\]|\\.){0,200}`/g, "<str>")
    .replace(/(?<![A-Za-z_\d])[-+]?\d+(\.\d+)?/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

/**
 * A frame's file served from a host: a browser's bundle. Not `app:///…` or `file:///…`, which have none; nor a bundler's
 * own source name (`webpack://app/./src/a.js`) or a share (`file://host/…`), whose host is no origin.
 */
const SERVED = /^(?!(?:webpack|turbopack|file):)[a-z][a-z0-9+.-]*:\/\/[^/?#]/i;
/** A content hash wherever a file comes from: 8 or more letters and digits, one of each at least (`main.3f9a2c1b.js`). */
const DIGIT_HASH = /([.\-_])(?=[0-9a-zA-Z]*\d)(?=[0-9a-zA-Z]*[a-zA-Z])[0-9a-zA-Z]{8,}(\.(?:m?js|cjs))$/;
/** The end of a bundle file's name where a content hash stands, after some name: 8 or more letters and digits, or 8 of base64url. */
const HASH_AT = /([^/\\][.\-_])([0-9a-zA-Z]{8,}|[\w-]{8})(\.(?:m?js|cjs))$/;
/** A camelCase name's parts: `find` `By` `Id`; a run of capitals is one (`parse` `JSON`), a digit ends its part (`s3` `Url`) but in `k8s`. */
const PARTS = /[A-Za-z]\d+[a-z]{1,2}(?![a-z])|(?:[A-Z]+(?![a-z])|[A-Z]?[a-z]+)\d*/g;
const vowels = (t: string) => t.replace(/[^aeiou]/gi, "").length;

/**
 * Letters (and digits after them) that read as camelCase. A vowel-less part of up to 5 letters is an abbreviation
 * wherever it stands (`jwtUtils`, `getPgTxn`, `s3Url`), told by its shape: a list of them never ends. What random letters
 * have more often is limited: one run of capitals (`parseJSON`), with a word of three letters when an abbreviation is
 * there too, or one single letter (`getXAxis`), with such a word and no run or abbreviation.
 */
function camelCase(t: string): boolean {
  let [words, runs, abbreviations, singles] = [0, 0, 0, 0];
  for (const part of t.match(PARTS) ?? []) {
    const p = part.replace(/\d+$/, "");
    if (p.length === 1 && p === part) singles++;
    else if (p.length > 1 && !/[a-z]/.test(p)) runs++;
    else if (/\d/.test(p) || !/[aeiouy]/i.test(p)) {
      if (p.length > 5) return false;
      abbreviations++;
    } else if (p.length > 2) words++;
  }
  if (singles) return singles === 1 && !runs && !abbreviations && words > 0;
  return runs === 0 || (runs === 1 && (!abbreviations || words > 0));
}

/**
 * Whether 8 letters read as a name's last word, by what each bundler can write. Small letters: Bun's hashes have no `i`,
 * `l`, `o` or `u`, so one of those is a word; else two vowels, one with a `y` that does not end the word, or one and no
 * `q`, `x` or `z` (`strength`, `npmfetch`). Capitals (esbuild): two vowels, no five consonants in a row and no `J`, `Q`,
 * `X` or `Z`. Both (Vite, Rollup): camelCase.
 */
function isWord(t: string): boolean {
  if (!/[A-Z]/.test(t)) return /[ilou]|[aeiou].*y[a-z]|y.*[aeiou]/.test(t) || vowels(t) > 1 || (vowels(t) === 1 && !/[qxz]/.test(t));
  if (!/[a-z]/.test(t)) return vowels(t) > 1 && !/[^AEIOU]{5}|[JQXZ]/.test(t);
  return camelCase(t);
}

/**
 * For a bundle a host served only (`hashRule`).
 * Whether what stands there is a hash (`main.3f9a2c1b.js`, Bun's `main-cqkjcepy.js`, esbuild's `chunk-ABCDWXYZ.js`,
 * Vite's `index-B2_x-9Qa.js`) and not the name's last words (`docs-workspace.js`, `user-findById.js`): v2 grouping skips a
 * frame whose file is hashed, so an unbundled app's file must not look like one. Letters and digits are a hash. Letters
 * alone are one only at 8, the length Bun, esbuild, Vite and Rollup write, and when they read as no word; with a `-` or
 * `_`, when both cases are there and it reads neither as plain parts nor as camelCase. A word that cannot be told from a
 * hash keeps its name: a missed hash splits an issue between two builds, a masked name merges unrelated ones. Over 2 M
 * random hashes each, 1.7 % of Bun's, 2.3 % of esbuild's and 8.3 % of Vite's read as words so (41 % of Vite's would if
 * only a digit told one).
 */
function isHash(t: string): boolean {
  if (/[-_]/.test(t)) {
    if (!/[A-Z]/.test(t) || !/[a-z]/.test(t) || t.split(/[-_]/).every((p) => /^[A-Z]?[a-z]*\d*$/.test(p))) return false;
    return /[-_]$|(?<![a-z\d])\d+[a-z]/i.test(t) || !camelCase(t);
  }
  if (/\d/.test(t)) return /[a-zA-Z]/.test(t);
  return t.length === 8 && !isWord(t);
}

/** A file's name with its content hash as `<hash>`, told by a digit alone: for a file no URL's host served, or one a source map names. */
export const withoutDigitHash = (file: string): string => file.replace(DIGIT_HASH, "$1<hash>$2");

/** The same for a bundle a host served, by `isHash`. */
const withoutBundleHash = (file: string): string =>
  file.replace(HASH_AT, (m, before: string, t: string, ext: string) => (isHash(t) ? `${before}<hash>${ext}` : m));

/**
 * The hash rule for a frame's file, by where the frame comes from. No rule on letters alone tells every word from a hash
 * (`parseIDs`, `XMLtoCSV`, `2_1Roles`), and a masked name merges unrelated issues, so the wide one is only for a file with
 * a URL's host, where bundles are the norm. Limits: a server bundle, or one whose frames were rewritten to `app:///`,
 * with hashed names and no maps can split an issue between builds when a hash has no digit (Bun: 1 build in 20) or has a
 * `-` or `_`; an app served unbundled to a browser can still have such a name masked.
 */
const hashRule = (f: string) => (SERVED.test(f) ? withoutBundleHash : withoutDigitHash);

const SOURCE_ROOTS = new Set(["src", "lib", "app", "dist", "build", "assets", "static"]);
const isSlash = (c: number) => c === 47 || c === 92;

/**
 * An absolute path from its last source-root directory on (`/srv/x/src/a.ts` → `src/a.ts`), else as it is. A loop, not a
 * regex: every frame of an event runs it for v1, and the regex took 0.2 ms on a path of 500 parts.
 */
function fromSourceRoot(s: string): string {
  let at = /^[A-Za-z]:/.test(s) ? 2 : 0;
  let root = -1;
  let rest = 0;
  // Each round: a slash at `at`, then a part up to the next slash. An empty part ends the prefix; the last part is the file.
  while (isSlash(s.charCodeAt(at))) {
    let end = at + 1;
    while (end < s.length && !isSlash(s.charCodeAt(end))) end++;
    if (end === at + 1 || end === s.length) break;
    // The names are 3 to 6 characters: no other part is cut out and looked up.
    if (end - at >= 4 && end - at <= 7 && SOURCE_ROOTS.has(s.slice(at + 1, end))) [root, rest] = [at + 1, end];
    at = end;
  }
  return root < 0 ? s : `${s.slice(root, rest)}/${s.slice(rest + 1)}`;
}

/** A frame's file without origin, query, fragment or absolute prefix. */
export function withoutPrefix(f: string): string {
  // `s`: without it a line break stops `.*`, and every `?` scans the rest again.
  let s = f.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/[?#].*$/s, "");
  s = s.replace(/^.*\/node_modules\//, "node_modules/");
  // Absolute install prefixes differ per machine: keep the path from the source root on.
  return fromSourceRoot(s);
}

/** A frame's file without origin, query, fragment, absolute prefix or content hash. */
export const normalizeFilename = (f: string): string => hashRule(f)(withoutPrefix(f));

/** A frame's file as grouping reads it; a source map's answer went through `sourceName` already. */
const frameFile = (f: Frame) => (f.symbolicated ? f.filename! : normalizeFilename(f.filename ?? f.abs_path ?? "?"));

const normalizeFunction = (fn: string) => fn.replace(/^(Object|Module)\./, "").replace(/<anonymous>|\?/g, "?").replace(/\$\d+$/, "").slice(0, 256);

/** Every frame that counts: in-app ones when any frame is marked in-app, else all of them. */
function groupFrames(frames: Frame[]): Frame[] {
  const inApp = frames.filter((f) => f.in_app === true);
  return inApp.length ? inApp : frames.filter((f) => f.in_app !== false);
}

const minified = (f: Frame) => {
  const file = f.filename ?? f.abs_path ?? "";
  return !f.debug_id && !f.symbolicated && hashRule(file)(file) !== file;
};
/**
 * A runtime's frame with no source of its own (`Array.forEach (<anonymous>)`, `forEach@[native code]`, V8's old `native`,
 * V8's async `Promise.all (index 0)`, which both SDKs parse to the file `index 0` and mark in-app).
 */
const PSEUDO_FILE = /^(?:<anonymous>|\[native code\]|native|index \d+)?$/;
const pseudo = (f: Frame) => !f.module && PSEUDO_FILE.test(f.filename ?? f.abs_path ?? "");

/**
 * The parts the hash is taken over, each a line; empty when the event has nothing to group by. v2 takes the innermost
 * `V2_FRAMES` in-app frames that are neither minified (a frame symbolicated at ingest is no longer minified, so it
 * counts; one a partial symbolication left minified is skipped on its own, so a throw site groups the same either way)
 * nor a runtime pseudo-frame (`pseudo`: the same `Array.forEach` sits under unrelated throw sites, so it must never be
 * the group on its own once the bundle frames are skipped).
 */
export function defaultComponents(e: TelemetryEvent, version: GroupingVersion = GROUPING_VERSION): string[] {
  const ex = e.exception?.values ?? [];
  // The primary exception is the last one (the SDKs put the outermost cause last).
  const primary = ex[ex.length - 1];
  if (primary) {
    const fs = groupFrames(primary.stacktrace?.frames ?? []);
    // Minified bundle frames with no debug ID resolve to nothing stable until symbolication (P3): v1 skips them only
    // when all are minified (as P1 did); v2 skips each one.
    const usable = version === 2 ? fs.filter((f) => !pseudo(f) && !minified(f)).slice(-V2_FRAMES) : fs.length && !fs.every(minified) ? fs : [];
    const frameParts = usable.map((f) => `frame:${f.module || frameFile(f)}:${normalizeFunction(f.function ?? "?")}`);
    if (frameParts.length) return [`type:${primary.type ?? ""}`, ...frameParts];
    if (primary.type || primary.value) return [`type:${primary.type ?? ""}`, `value:${normalizeText(primary.value ?? "")}`];
  }
  if (e.message) return [`message:${normalizeText(e.message)}`];
  return [];
}

/** The grouping components: the client's fingerprint (with `{{ default }}` expanded) or the default ones. */
export function components(e: TelemetryEvent, version: GroupingVersion = GROUPING_VERSION): string[] {
  const fp = e.fingerprint;
  if (fp?.length) return fp.flatMap((p) => (/^\{\{\s*default\s*\}\}$/.test(p) ? defaultComponents(e, version) : [`fp:${p}`]));
  const d = defaultComponents(e, version);
  return d.length ? d : [`empty:${e.platform}`];
}

/** The event's group under one version: SHA-256 over `v<version>` and its components, as 32 hex characters. */
export async function fingerprint(e: TelemetryEvent, version: GroupingVersion = GROUPING_VERSION): Promise<{ hash: string; components: string[]; version: GroupingVersion }> {
  const parts = components(e, version);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`v${version}\n${parts.join("\n")}`));
  return { hash: hex(digest).slice(0, 32), components: parts, version };
}

/** One line naming where it happened: the innermost in-app frame, else the transaction. */
export function culprit(e: TelemetryEvent): string {
  const ex = e.exception?.values ?? [];
  const fs = groupFrames(ex[ex.length - 1]?.stacktrace?.frames ?? []);
  const f = fs[fs.length - 1];
  if (f) return safeText(`${f.module || frameFile(f)} in ${f.function ?? "?"}`, 256);
  return safeText(e.transaction ?? "", 256);
}

/** The issue's type line: the primary exception's type, else the message's start. */
export function issueType(e: TelemetryEvent): string {
  const ex = e.exception?.values ?? [];
  const p = ex[ex.length - 1];
  return safeText(p?.type || (p?.value ? "Error" : "") || e.message?.split("\n")[0] || "Event", 200);
}
