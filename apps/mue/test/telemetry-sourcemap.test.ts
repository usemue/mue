// P3 step 1: the pure source-map module (src/telemetry/sourcemap.ts), grouping v2 (fingerprint.ts, with the v1 golden
// vectors from P2's head) and the arm-3 issue text (event-text.ts). Fixture bundles are built here by Bun 1.3 (minified,
// external maps, `//# debugId=`), thrown in this process, and parsed by the SDK's own stack parser.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodedMappings, originalPositionFor, TraceMap, traceSegment } from "@jridgewell/trace-mapping";
import { defaultStackParser } from "@sentry/browser";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { eventText } from "../src/telemetry/event-text.ts";
import { components, fingerprint, GROUPING_VERSION, normalizeFilename } from "../src/telemetry/fingerprint.ts";
import { badText, safeText } from "../src/telemetry/normalize.ts";
import { FILTERED } from "../src/telemetry/scrub.ts";
import {
  codeBraces, debugIdsByFile, decodeMappings, derivedDebugId, enclosingFunction, eventRefs, firstLooked, jsDebugId, lookedAt, mapCost, MapCache, nameCandidates, normalizeDebugId, originalPosition, parseMap, sourceName, SOURCEMAP_LIMITS, symbolicate, validateMap,
  validName, withSymbolicated, type ParsedMap,
} from "../src/telemetry/sourcemap.ts";
import { parseStack } from "../src/sdk/core.ts";
import { cpuMs } from "./cpu-time.ts";

const ev = (x: Partial<TelemetryEvent>): TelemetryEvent => ({ event_id: "0".repeat(32), timestamp: 1_765_000_000, platform: "javascript", level: "error", release: "app@1", environment: "production", ...x });

const vlq = (n: number) => {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let d = v & 31;
    v >>>= 5;
    if (v) d |= 32;
    out += "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[d];
  } while (v);
  return out;
};
/** A map of one source: generated line i + 1, column 0 → original (line, column) `at[i]` (0-based). */
const posMap = (content: string, at: [number, number][]) => {
  let pl = 0;
  let pc = 0;
  const mappings = at.map(([l, c]) => {
    const seg = `AA${vlq(l - pl)}${vlq(c - pc)}`;
    [pl, pc] = [l, c];
    return seg;
  }).join(";");
  return JSON.stringify({ version: 3, sources: ["src/app.ts"], sourcesContent: [content], names: [], mappings });
};

let dir: string;
let bundle: { js: string; jsText: string; map: string; name: string };

const CART = `export interface Item { sku: string; price: { amount: number } }
const secretNote = "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
export class Cart {
  items: Item[] = [];
  add(i: Item) { this.items.push(i); }
  total(): number {
    // a comment with a { brace
    const label = \`sum \${"{"}\`;
    return this.items.reduce((n, i) => n + priceOf(i), 0) + label.length * 0 + secretNote.length * 0;
  }
}
export function priceOf(i: Item): number {
  return i.price.amount;
}
export const checkout = async (c: Cart) => {
  await Promise.resolve();
  return c.total();
};
`;
const MAIN = `import { Cart, checkout } from "./cart.ts";
export function viaSync() {
  const c = new Cart();
  c.add({ sku: "a", price: { amount: 1 } });
  c.add({ sku: "b" } as never);
  return c.total();
}
export async function viaAwait() {
  const c = new Cart();
  c.add({ sku: "b" } as never);
  return await checkout(c);
}
`;

async function build(src: Record<string, string>, out: string): Promise<{ js: string; jsText: string; map: string; name: string }> {
  for (const [f, text] of Object.entries(src)) {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", f), text);
  }
  const r = await Bun.build({ entrypoints: [join(dir, "src/main.ts")], outdir: join(dir, out), minify: true, sourcemap: "external", naming: "[name]-[hash].[ext]", target: "browser", format: "esm" });
  if (!r.success) throw new Error(String(r.logs));
  const name = readdirSync(join(dir, out)).find((f) => f.endsWith(".js"))!;
  const js = join(dir, out, name);
  return { js, jsText: readFileSync(js, "utf8"), map: readFileSync(`${js}.map`, "utf8"), name };
}

async function thrown(fn: () => unknown): Promise<TelemetryEvent> {
  let err: Error | undefined;
  try {
    await fn();
  } catch (e) {
    err = e as Error;
  }
  return ev({ exception: { values: [{ type: err!.name, value: err!.message, stacktrace: { frames: parseStack(err!.stack) } }] } });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "mue-sourcemap-"));
  bundle = await build({ "cart.ts": CART, "main.ts": MAIN }, "out");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("debug IDs", () => {
  test("Bun writes `//# debugId=` (32 hex) and the map's debugId; both normalise to the same lower-case UUID", () => {
    const fromJs = jsDebugId(bundle.jsText);
    const v = validateMap(bundle.map);
    expect(v.ok).toBe(true);
    expect(fromJs).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(v.ok && v.debugId).toBe(fromJs!);
  });

  test("normalise: Bun's 32 hex, rolldown's dashed UUID, upper case; garbage is null", () => {
    expect(normalizeDebugId("8EB12EE1C531269564756E2164756E21")).toBe("8eb12ee1-c531-2695-6475-6e2164756e21");
    expect(normalizeDebugId("8eb12ee1-c531-2695-6475-6e2164756e21")).toBe("8eb12ee1-c531-2695-6475-6e2164756e21");
    expect(normalizeDebugId("8EB12EE1-C531-2695-6475-6E2164756E21-0")).toBe("8eb12ee1-c531-2695-6475-6e2164756e21");
    for (const bad of ["", "xyz", "8eb12ee1", 42, null, "8eb12ee1-c531-2695-6475-6e2164756e2g", "a".repeat(80)]) expect(normalizeDebugId(bad)).toBeNull();
  });

  test("the last `//# debugId=` at the file's end wins; none in the middle of code", () => {
    expect(jsDebugId(`let a=1;\n//# debugId=11111111111111111111111111111111\n`)).toBe("11111111-1111-1111-1111-111111111111");
    expect(jsDebugId(`let s="//# debugId=11111111111111111111111111111111";`)).toBeNull();
    expect(jsDebugId("let a=1;")).toBeNull();
  });

  test("a derived ID depends only on the bytes", async () => {
    const a = await derivedDebugId("same bytes");
    expect(a).toBe(await derivedDebugId(new TextEncoder().encode("same bytes")));
    expect(a).not.toBe(await derivedDebugId("other bytes"));
    expect(normalizeDebugId(a)).toBe(a);
  });

  test("debug_meta images of type sourcemap only, by code file", () => {
    const m = debugIdsByFile({ images: [{ type: "sourcemap", code_file: "https://x/a-1.js", debug_id: "8EB12EE1C531269564756E2164756E21" }, { type: "elf", code_file: "b", debug_id: "8eb12ee1-c531-2695-6475-6e2164756e21" }, { type: "sourcemap", code_file: "c", debug_id: "nope" }, null] });
    expect([...m]).toEqual([["https://x/a-1.js", "8eb12ee1-c531-2695-6475-6e2164756e21"]]);
    expect(debugIdsByFile("x").size).toBe(0);
  });
});

describe("hostile uploads (plan table): each refused with its named problem", () => {
  const ok = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" });
  test.each([
    ["not JSON", "{", "bad_map"],
    ["not an object", "[1]", "bad_map"],
    ["version 2", JSON.stringify({ version: 2, sources: [], mappings: "" }), "bad_map"],
    ["mappings not a string", JSON.stringify({ version: 3, sources: [], mappings: 5 }), "bad_map"],
    ["sources over 5000", JSON.stringify({ version: 3, sources: Array.from({ length: 5001 }, (_, i) => `s${i}`), mappings: "" }), "bad_map"],
    ["names over 200k", JSON.stringify({ version: 3, sources: [], names: Array.from({ length: 200_001 }, () => "n"), mappings: "" }), "bad_map"],
    ["sources not strings", JSON.stringify({ version: 3, sources: [1], mappings: "" }), "bad_map"],
    ["index map", JSON.stringify({ version: 3, sections: [], sources: [], mappings: "" }), "bad_map"],
    ["sourcesContent not strings", JSON.stringify({ version: 3, sources: ["a"], sourcesContent: [{}], mappings: "" }), "bad_map"],
    ["a source over 1024 characters (P3-36)", JSON.stringify({ version: 3, sources: ["a".repeat(1025)], mappings: "" }), "bad_map"],
    ["a name over 1024 characters (P3-36)", JSON.stringify({ version: 3, sources: [], names: ["n".repeat(1025)], mappings: "" }), "bad_map"],
    ["a sourceRoot over 1024 characters (P3-40)", JSON.stringify({ version: 3, sourceRoot: "r".repeat(1025), sources: [], mappings: "" }), "bad_map"],
    ["a debugId that is no UUID", JSON.stringify({ version: 3, sources: [], mappings: "", debugId: "nope" }), "bad_debug_id"],
    ["over 16 MB decompressed", ok.padEnd(SOURCEMAP_LIMITS.mapBytes + 1, " "), "too_large"],
  ])("%s → %s", (_, text, problem) => {
    const v = validateMap(text);
    expect(v.ok).toBe(false);
    expect(!v.ok && v.problem).toBe(problem as never);
  });

  test("P3-36: a source or name of exactly 1024 characters passes", () => {
    expect(validateMap(JSON.stringify({ version: 3, sources: ["a".repeat(1024), null], names: ["n".repeat(1024)], mappings: "" })).ok).toBe(true);
  });

  test("a valid map passes; `sources` like ../../etc/passwd or file:/// are display text only", () => {
    const v = validateMap(JSON.stringify({ version: 3, sources: ["../../etc/passwd", "file:///etc/shadow", "webpack://app/./src/x.ts"], mappings: "" }));
    expect(v.ok).toBe(true);
    expect(sourceName("../../etc/passwd")).toBe("etc/passwd");
    expect(sourceName("file:///etc/shadow")).toBe("etc/shadow");
    expect(sourceName("webpack://app/./src/x.ts")).toBe("src/x.ts");
    // No bundler named an original file: only letters with a digit, and no sign, are a hash there.
    for (const name of ["src/password-strength.js", "src/user-findById.js", "src/lib-cqkjcepy.js", "src/seed-2_1Roles.js"]) expect(sourceName(`webpack://app/./${name}`)).toBe(name);
    expect(sourceName("../node_modules/x/dist/chunk-1a2b3c4d.js")).toBe("node_modules/x/dist/chunk-<hash>.js");
  });

  test("artifact names: relative, a safe alphabet, no `..`, at most 300 characters", () => {
    for (const good of ["assets/index-CHENAvC-.js", "main-380sc7az.js", "a/b@2/c+d~e.mjs"]) expect(validName(good)).toBe(true);
    for (const bad of ["", "../x.js", "a/../x.js", "/abs.js", "a//b.js", "a b.js", "a\\b.js", "./a.js", "x".repeat(301), 5]) expect(validName(bad)).toBe(false);
  });
});

describe("name matching", () => {
  test("URL path → its segment-aligned suffixes with a directory, longest first; origin, query and fragment dropped; only script files", () => {
    expect(nameCandidates("https://shop.example/static/assets/index-ab12cd34.js?v=1#x")).toEqual(["static/assets/index-ab12cd34.js", "assets/index-ab12cd34.js"]);
    expect(nameCandidates("app:///main-1a2b3c4d.mjs")).toEqual(["main-1a2b3c4d.mjs"]);
    expect(nameCandidates("webpack://app/./src/x.ts")).toEqual([]);
    expect(nameCandidates("native")).toEqual([]);
    expect(nameCandidates("/a/../../b-1.js")).toEqual(["a/b-1.js"]);
  });

  // The one name rule (P4 C6): what each served file may match by name. A content hash decides nothing here.
  test.each([
    // A bare name matches only a file served at the root, hashed or not (P3-49/59/64).
    ["https://shop.example/main.js", ["main.js"]],
    ["https://shop.example/index-ab12cd34.js", ["index-ab12cd34.js"]],
    ["/main.js", ["main.js"]],
    ["main.js", ["main.js"]],
    ["file:///main.js", ["main.js"]],
    ["app:///main.js", ["main.js"]],
    // Under a prefix: names with a directory only; a bare name never.
    ["https://shop.example/static/main.js", ["static/main.js"]],
    ["https://shop.example/static/assets/index-ab12cd34.js", ["static/assets/index-ab12cd34.js", "assets/index-ab12cd34.js"]],
    ["https://shop.example/static/dist/main.js?v=2#L1", ["static/dist/main.js", "dist/main.js"]],
    ["file:///srv/app/dist/main.js", ["srv/app/dist/main.js", "app/dist/main.js", "dist/main.js"]],
    // Other schemes never match (P3-63).
    ["chrome-extension://abcdef/main.js", []],
    ["moz-extension://abcdef/content/main.js", []],
    ["webpack://app/./dist/main.js", []],
    ["blob:https://shop.example/1234", []],
    // Third-party files under a prefix never reach a bare main.js (P3-49/59/64 probes).
    ["https://cdn.thirdparty.example/widget/v9/main.js", ["widget/v9/main.js", "v9/main.js"]],
    ["/srv/api/node_modules/left-pad/main.js", ["srv/api/node_modules/left-pad/main.js", "api/node_modules/left-pad/main.js", "node_modules/left-pad/main.js", "left-pad/main.js"]],
    // A bad segment stops at itself: the shorter, valid suffixes stay.
    ["https://cdn.example/widget%20v9/main.js", []],
    ["https://cdn.example/x/widget%20v9/lib/main.js", ["lib/main.js"]],
    ["https://cdn.example/w=9/main.js", []],
    ["https://cdn.example/a,b/main.js", []],
    ["https://shop.example/_next/(g)/main.js", []],
    // Segment-aligned suffix: dist/index.js is a trailing pair of node_modules/x/dist/index.js (rule 2 allows it).
    ["/srv/node_modules/x/dist/index.js", ["srv/node_modules/x/dist/index.js", "node_modules/x/dist/index.js", "x/dist/index.js", "dist/index.js"]],
    ["https://shop.example/xdist/index.js", ["xdist/index.js"]],
  ] as const)("%s → %j", (file, names) => {
    expect(nameCandidates(file)).toEqual([...names]);
  });

  test("an event's refs: its debug_meta IDs for those files, names for the rest; non-script frames none", () => {
    const e = ev({
      debug_meta: { images: [{ type: "sourcemap", code_file: "https://x/assets/a-11111111.js", debug_id: "11111111111111111111111111111111" }] },
      exception: { values: [{ type: "E", stacktrace: { frames: [{ filename: "https://x/assets/a-11111111.js", abs_path: "https://x/assets/a-11111111.js", lineno: 1, colno: 2 }, { filename: "https://x/assets/b-22222222.js", lineno: 3, colno: 4 }, { filename: "src/x.py", lineno: 1 }] } }] },
    });
    expect(eventRefs(e)).toEqual({ debugIds: ["11111111-1111-1111-1111-111111111111"], names: ["assets/b-22222222.js"] });
  });
});

describe("symbolication over a real Bun bundle", () => {
  const resolver = (): ParsedMap => parseMap(bundle.map, jsDebugId(bundle.jsText)!, "fl_test");

  test("innermost frame → original file, line, function, 5 + 1 + 5 context lines equal to the source", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const pm = resolver();
    const r = symbolicate(e, () => pm);
    expect(r.status).toBe("ok");
    const frames = r.frames![0]!.frames.filter((f) => f.mapped);
    const inner = frames.at(-1)!;
    expect(inner).toMatchObject({ filename: "src/cart.ts", function: "priceOf", lineno: 13, in_app: true });
    const lines = CART.split("\n");
    expect(inner.context_line).toBe(lines[12]!);
    expect(inner.pre_context).toEqual(lines.slice(7, 12));
    expect(inner.post_context).toEqual(lines.slice(13, 18));
    // JavaScriptCore drops `viaSync`'s frame (a strict-mode tail call), so the bundle's frames start at `total`.
    expect(frames.map((f) => f.function).slice(-3)).toEqual(["total", "total", "priceOf"]);
  });

  test("bit-exact against trace-mapping's own lookup for every mapped frame", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const tm = new TraceMap(JSON.parse(bundle.map));
    const r = symbolicate(e, () => resolver());
    const raw = e.exception!.values[0]!.stacktrace!.frames;
    r.frames![0]!.frames.forEach((s, i) => {
      if (!s.mapped) return;
      const p = originalPositionFor(tm, { line: raw[i]!.lineno!, column: raw[i]!.colno! - 1 });
      expect([s.lineno, s.colno! - 1]).toEqual([p.line!, p.column!]);
    });
  });

  test("context lines are cut at 300 characters; only the innermost 10 in-app frames get context", () => {
    const long = `function f() { throw new Error("x" + "${"y".repeat(400)}"); }\n`;
    const pm = parseMap(JSON.stringify({ version: 3, sources: ["src/l.ts"], sourcesContent: [long], names: [], mappings: "AAAA" }), "11111111-1111-1111-1111-111111111111", "fl_test");
    const frames = Array.from({ length: 12 }, () => ({ filename: "https://x/l-1a2b3c4d.js", lineno: 1, colno: 1, in_app: true }));
    const r = symbolicate(ev({ exception: { values: [{ type: "E", stacktrace: { frames } }] } }), () => pm);
    const fs = r.frames![0]!.frames;
    expect(fs.at(-1)!.context_line!.length).toBe(300);
    expect(fs.filter((f) => f.context_line !== undefined).length).toBe(10);
    expect(fs[0]!.context_line).toBeUndefined();
    expect(fs[11]!.context_line).toBeDefined();
  });

  test("statuses: no map, budget, error, partial; a Python stack needs none (null)", () => {
    const pm = resolver();
    const frames = [{ filename: "https://x/a-1a2b3c4d.js", lineno: 1, colno: 1, in_app: true }, { filename: "https://x/b-1a2b3c4d.js", lineno: 1, colno: 1, in_app: true }];
    const e = ev({ exception: { values: [{ type: "E", stacktrace: { frames } }] } });
    expect(symbolicate(e, () => "no_map")).toEqual({ frames: null, status: "no_map" });
    expect(symbolicate(e, () => "budget").status).toBe("budget");
    expect(symbolicate(e, () => "error").status).toBe("error");
    expect(symbolicate(e, (f) => (f.filename!.includes("/a-") ? pm : "no_map")).status).toBe("partial");
    expect(symbolicate(ev({ platform: "python", exception: { values: [{ type: "E", stacktrace: { frames: [{ filename: "app/x.py", lineno: 3 }] } }] } }), () => pm)).toEqual({ frames: null, status: null });
  });

  test("a map's sourcesContent secret is in the context (ingest scrubs it, not this pure module)", async () => {
    const pm = resolver();
    const raw = parseStack(new Error("x").stack);
    expect(raw.length).toBeGreaterThan(0);
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const all = JSON.stringify(symbolicate(e, () => pm).frames);
    expect(all).toContain("secretNote.length");
  });
});

describe("enclosing function names from source", () => {
  const at = (src: string, marker: string) => {
    const i = src.indexOf(marker);
    return enclosingFunction(src, i, codeBraces(src));
  };
  test.each([
    ["function declaration", "function alpha(a, b = g(1)) {\n  X;\n}", "alpha"],
    ["method with a return type", "class C {\n  beta(x: number): Promise<void> {\n    X;\n  }\n}", "beta"],
    ["async method", "class C { async gamma() { X; } }", "gamma"],
    ["arrow bound to a const", "const delta = async (a: string) => {\n  X;\n};", "delta"],
    ["function expression bound", "const eps = function (a) { X; };", "eps"],
    ["object property arrow", "const o = { zeta: (a) => { X; } };", "zeta"],
    ["anonymous callback → the enclosing named one", "function outer() { list.forEach((i) => { X; }); }", "outer"],
    ["if/for blocks are not functions", "function theta() { if (a) { for (;;) { X; } } }", "theta"],
  ])("%s", (_, src, name) => expect(at(src, "X")).toBe(name));

  test("braces in strings, templates and comments never count (real braces over the Bun fixture's source)", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const pm = parseMap(bundle.map, "11111111-1111-1111-1111-111111111111", "fl_test");
    const fs = symbolicate(e, () => pm).frames![0]!.frames.filter((f) => f.mapped);
    expect(fs.some((f) => f.function === "total")).toBe(true);
  });
});

describe("the map cache and the cold-parse budget", () => {
  const pm = (id: string, bytes: number): ParsedMap => ({ debugId: id, fileKey: "fl_test", bytes, segments: decodeMappings(""), names: [], sources: [], content: [], offsets: new Map(), braces: new Map(), keys: new Map(), fns: new Map() });
  test("LRU by map bytes; a map over the cap is not kept; keys are per project", () => {
    const c = new MapCache(100);
    c.put("p", pm("a", 40));
    c.put("p", pm("b", 40));
    expect(c.get("p", "a")).toBeDefined();
    c.put("p", pm("c", 40));
    expect(c.get("p", "b")).toBeUndefined();
    expect(c.get("p", "a")).toBeDefined();
    expect(c.bytes).toBe(80);
    c.put("p", pm("huge", 500));
    expect(c.get("p", "huge")).toBeUndefined();
    expect(c.get("q", "a")).toBeUndefined();
    expect(c.takeUsed().map((u) => u.debugId).sort()).toEqual(["a", "b", "c", "huge"]);
    expect(c.takeUsed()).toEqual([]);
  });

  test("cold parses per (project, minute): the 11th is refused, another project or the next minute has room", () => {
    let now = 60_000 * 1000;
    const c = new MapCache(100, () => now);
    for (let i = 0; i < 10; i++) expect(c.admit("p", 10)).toBe(true);
    expect(c.admit("p", 10)).toBe(false);
    expect(c.admit("q", 10)).toBe(true);
    now += 60_000;
    expect(c.admit("p", 10)).toBe(true);
  });
});

describe("grouping v2", () => {
  const golden = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/telemetry/grouping-v1-golden.json"), "utf8")) as { cases: Record<string, { event: TelemetryEvent; components: string[]; hash: string }> };

  test("v1 hashes and components are unchanged from P2's head (golden vectors)", async () => {
    expect(Object.keys(golden.cases).length).toBeGreaterThan(10);
    for (const [name, c] of Object.entries(golden.cases)) {
      expect({ name, components: components(c.event, 1) }).toEqual({ name, components: c.components });
      expect({ name, hash: (await fingerprint(c.event, 1)).hash }).toEqual({ name, hash: c.hash });
    }
  });

  test("new issues are v2; v2 hashes differ from v1 even for the same parts", async () => {
    expect(GROUPING_VERSION).toBe(2);
    const e = golden.cases["type_value_only"]!.event;
    expect(components(e, 2)).toEqual(components(e, 1));
    expect((await fingerprint(e)).version).toBe(2);
    expect((await fingerprint(e, 2)).hash).not.toBe((await fingerprint(e, 1)).hash);
  });

  test("v2 groups by the innermost 5 in-app frames: callers beyond them do not split", async () => {
    const deep = (outer: string) => ev({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: [{ filename: `src/${outer}.ts`, function: outer, in_app: true }, ...["a", "b", "c", "d", "e"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true }))] } }] } });
    expect((await fingerprint(deep("route1"), 2)).hash).toBe((await fingerprint(deep("route2"), 2)).hash);
    expect((await fingerprint(deep("route1"), 1)).hash).not.toBe((await fingerprint(deep("route2"), 1)).hash);
  });

  test("one throw site, sync vs await call path, symbolicated: 1 v2 group (v1: 2)", async () => {
    const mod = await import(bundle.js);
    const a = await thrown(() => mod.viaSync());
    const b = await thrown(() => mod.viaAwait());
    const pm = parseMap(bundle.map, jsDebugId(bundle.jsText)!, "fl_test");
    const va = withSymbolicated(a, symbolicate(a, () => pm).frames);
    const vb = withSymbolicated(b, symbolicate(b, () => pm).frames);
    const inner = (e: TelemetryEvent) => e.exception!.values[0]!.stacktrace!.frames.filter((f) => f.symbolicated).map((f) => f.function);
    expect(inner(va).at(-1)).toBe("priceOf");
    // Restrict to the bundle's own frames (the test harness's frames differ per call path anyway).
    const own = (e: TelemetryEvent): TelemetryEvent => ({ ...e, exception: { values: e.exception!.values.map((x) => ({ ...x, stacktrace: { frames: x.stacktrace!.frames.filter((f) => f.symbolicated || /native|reduce/.test(f.filename ?? "")) } })) } });
    const [h2a, h2b] = [await fingerprint(own(va), 2), await fingerprint(own(vb), 2)];
    expect(h2a.components.slice(-2)).toEqual(h2b.components.slice(-2));
  });

  test("minified frames with no symbolication still fall back to type + value under v2", () => {
    const e = golden.cases["minified"]!.event;
    expect(components(e, 2)).toEqual(["type:TypeError", "value:Cannot read properties of undefined (reading <str>)"]);
  });

  test("a symbolicated frame is no longer minified: v2 groups by its original file and function", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const pm = parseMap(bundle.map, jsDebugId(bundle.jsText)!, "fl_test");
    const v = withSymbolicated(e, symbolicate(e, () => pm).frames);
    expect(components(v, 2)).toContain("frame:src/cart.ts:priceOf");
  });
});

describe("issue text (arm 3)", () => {
  test("symbolicated frames with context, flags and the release's commit; --raw shows the frames as sent", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const pm = parseMap(bundle.map, jsDebugId(bundle.jsText)!, "fl_test");
    const { frames } = symbolicate(e, () => pm);
    const text = eventText(e, Infinity, { frames, flags: { new_pricing: true, layout: "b" }, sha: "0123456789abcdef0123456789abcdef01234567" });
    expect(text).toContain("at priceOf (src/cart.ts:13:");
    expect(text).toContain(">");
    expect(text).toContain("13 |   return i.price.amount;");
    expect(text).toContain("flags: new_pricing=true, layout=b");
    expect(text).toContain("(commit 0123456789abcdef0123456789abcdef01234567)");
    const raw = eventText(e, Infinity, { frames, raw: true });
    expect(raw).toContain(bundle.name);
    expect(raw).not.toContain("src/cart.ts");
    expect(raw).not.toContain(" | ");
    // No symbolication: the raw frames, as before P3.
    expect(eventText(e)).toBe(eventText(e, Infinity, {}));
  });
});

describe("issue text under the thread's cap", () => {
  test("a deep symbolicated stack gives way before the release, commit, flags and breadcrumbs do", () => {
    const frames = Array.from({ length: 12 }, (_, i) => ({ filename: `src/m${i}.ts`, function: `f${i}`, lineno: 10, colno: 1, in_app: true, context_line: "x".repeat(200), pre_context: Array(5).fill("p".repeat(200)), post_context: Array(5).fill("q".repeat(200)) }));
    const e = ev({ exception: { values: [{ type: "TypeError", value: "boom", stacktrace: { frames } }] }, breadcrumbs: { values: [{ timestamp: 1, category: "ui.action", message: "click Add A1" }] } });
    const text = eventText(e, 4000, { flags: { promo: true }, sha: "a".repeat(40) });
    expect(text.length).toBeLessThanOrEqual(4000 + 60);
    expect(text).toContain(`(commit ${"a".repeat(40)})`);
    expect(text).toContain("flags: promo=true");
    expect(text).toContain("ui.action: click Add A1");
    // The innermost frame keeps its context while room allows.
    expect(text).toContain("> 10 | " + "x".repeat(200));
    expect(text.indexOf("at f11 (")).toBeLessThan(text.indexOf("at f10 ("));
    // Without a cap: every frame with the context it carries (ingest keeps it for the innermost 10 only).
    expect(eventText(e).split("> 10 |").length - 1).toBe(12);
  });

  test("facts alone over the cap are cut at the end, as before", () => {
    const e = ev({ message: "m".repeat(5000) });
    const t = eventText(e, 1000);
    expect(t.endsWith("(cut; mue errors events for the whole event)")).toBe(true);
  });
});

describe("council fix round 1 (P3-1, P3-2, P3-5, P3-7)", () => {
  /** A hand-written map: generated line i + 1, column 0 → source 0, line `lines[i]` (0-based), column 0, name 0. */
  const handMap = (content: string, lines: number[], o: { source?: string; names?: string[] } = {}) => {
    const vlq = (n: number) => {
      let v = n < 0 ? (-n << 1) | 1 : n << 1;
      let out = "";
      do {
        let d = v & 31;
        v >>>= 5;
        if (v) d |= 32;
        out += "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[d];
      } while (v);
      return out;
    };
    let prev = 0;
    const mappings = lines.map((l) => {
      // [generated column 0, source +0, line delta, column +0, name +0]
      const seg = `AA${vlq(l - prev)}A${o.names ? "A" : ""}`;
      prev = l;
      return seg;
    }).join(";");
    return JSON.stringify({ version: 3, sources: [o.source ?? "src/app.ts"], sourcesContent: [content], names: o.names ?? [], mappings });
  };
  const at = (line: number, file = "https://shop.example/assets/app-1a2b3c4d.js") => ({ filename: file, abs_path: file, lineno: line, colno: 1, in_app: true });

  test("P3-1: only the innermost 30 frames of an exception are looked at; a function name is found once per (source, line)", async () => {
    const mod = await import(bundle.js);
    const e = await thrown(() => mod.viaSync());
    const inner = e.exception!.values[0]!.stacktrace!.frames.at(-1)!;
    const deep = ev({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: Array.from({ length: 250 }, () => inner) } }] } });
    const pm = parseMap(bundle.map, "11111111-1111-1111-1111-111111111111", "fl_test");
    let asked = 0;
    const r = symbolicate(deep, () => (asked++, pm));
    expect(asked).toBe(SOURCEMAP_LIMITS.frames);
    const fs = r.frames![0]!.frames;
    expect(fs).toHaveLength(250);
    expect(fs.filter((f) => f.mapped)).toHaveLength(SOURCEMAP_LIMITS.frames);
    expect(fs.slice(-SOURCEMAP_LIMITS.frames).every((f) => f.mapped && f.function === "priceOf")).toBe(true);
    expect(r.status).toBe("ok");
    // One back-scan for the one line all 30 frames are on.
    expect(pm.fns.size).toBe(1);
    expect(eventRefs(deep).names.length).toBeGreaterThan(0);
  });

  test("P3-2: every map-derived string is storable: astral at 299/300, NUL, lone surrogates (file, function, context)", () => {
    const content = [`${"x".repeat(299)}\u{1F600}tail`, "a\u0000b", "c\ud800d", "e\udc00f", "plain"].join("\n");
    const text = handMap(content, [0, 1, 2, 3], { source: "src/bad\u0000\ud800.ts", names: ["fn\udc00"] });
    const pm = parseMap(text, "33333333-3333-3333-3333-333333333333", "fl_test");
    const e = ev({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [at(1), at(2), at(3), at(4)] } }] } });
    const { frames, status } = symbolicate(e, () => pm);
    expect(status).toBe("ok");
    const strings: string[] = [];
    for (const f of frames![0]!.frames) strings.push(f.filename, f.function ?? "", f.raw ?? "", f.context_line ?? "", ...(f.pre_context ?? []), ...(f.post_context ?? []));
    expect(strings.filter(badText)).toEqual([]);
    const first = frames![0]!.frames[0]!;
    expect(first.context_line).toBe("x".repeat(299));
    expect(first.function).toBe("fn\ufffd");
    expect(frames![0]!.frames[1]!.context_line).toBe("ab");
    expect(frames![0]!.frames[2]!.context_line).toBe("c\ufffdd");
  });

  test("P3-5: v2 skips a minified frame on its own (an unmapped chunk among the innermost five does not split); v1 unchanged", async () => {
    const own = ["a", "b", "c", "d", "e", "f"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true }));
    const vendor = { filename: "https://shop.example/assets/vendor-9f8e7d6c.js", function: "t", lineno: 1, colno: 9, in_app: true };
    const plain = ev({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: own } }] } });
    const partial = ev({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: [...own.slice(0, 5), vendor, own[5]!] } }] } });
    expect((await fingerprint(partial, 2)).hash).toBe((await fingerprint(plain, 2)).hash);
    expect(components(partial, 2)).toEqual(components(plain, 2));
    // A frame a map resolved counts under the name the map gave it, whatever that reads like.
    const resolved = ev({ exception: { values: [{ type: "TypeError", value: "x", stacktrace: { frames: [{ filename: "src/lib-cqkjcepy.js", function: "f", in_app: true, symbolicated: true }] } }] } });
    expect(components(resolved, 2)).toEqual(["type:TypeError", "frame:src/lib-cqkjcepy.js:f"]);
    // v1 still groups by every frame, as P1/P2 did.
    expect(components(partial, 1)).toContain("frame:assets/vendor-<hash>.js:t");
  });

  test("P3-7: a map costs its decoded segments and what symbolication builds; the cache charges the growth", async () => {
    const pm = parseMap(bundle.map, "44444444-4444-4444-4444-444444444444", "fl_test");
    expect(pm.bytes).toBeGreaterThan(bundle.map.length);
    const before = pm.bytes;
    const c = new MapCache(before + 16);
    c.put("p", pm);
    expect(c.bytes).toBe(before);
    const mod = await import(bundle.js);
    symbolicate(await thrown(() => mod.viaSync()), () => pm);
    expect(pm.bytes).toBeGreaterThan(before + 16);
    c.settle();
    expect(c.get("p", pm.debugId)).toBeUndefined();
    expect(c.bytes).toBe(0);
  });
});

describe("council fix round 2 (P3-15, P3-16, P3-17, P3-18, P3-20)", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const at = (line: number) => ({ filename: FILE, abs_path: FILE, lineno: line, colno: 1, in_app: true });
  const exc = (frames: ReturnType<typeof at>[], type = "Error") => ({ type, value: "x", stacktrace: { frames } });

  test("P3-15: context lines from 100k and 1 MB source lines cost O(cut), not O(line): 10 events × 10 exceptions × 30 frames under 400 ms, same text", () => {
    // P3-30: NULs filling the bound must not hide that the line goes on (a secret's start the cut splits is dropped).
    // P3-34: such a line is `[Filtered]`, never cleaned whole: a 4 MB NUL-led line costs O(cut) too.
    const nulHeavy = `${"\u0000".repeat(900)}${"a ".repeat(140)}token=sk-ant-${"b".repeat(400)} and more text after it`;
    const nulLed = `${"\u0000".repeat(1200)}${"word ".repeat(800_000)}`;
    for (const line of ["word ".repeat(20_000), "word ".repeat(200_000), nulHeavy, nulLed]) {
      const content = Array.from({ length: 11 }, () => line).join("\n");
      const pm = parseMap(posMap(content, [[5, 0]]), "55555555-5555-5555-5555-555555555555", "fl_test");
      const events = Array.from({ length: 10 }, () => ev({ exception: { values: Array.from({ length: 10 }, () => exc(Array.from({ length: 30 }, () => at(1)))) } }));
      // The source's line index is built once per map (O(source), charged to the cache): built before the clock starts,
      // so the bar measures what every later event costs (on `92fdd5db`: ~4 s an event on 1 MB lines). Best of 3 (P3-32):
      // one run under a loaded host once took 705 ms.
      symbolicate(events[0]!, () => pm);
      let best = Infinity;
      let last: ReturnType<typeof symbolicate> | undefined;
      for (let run = 0; run < 3; run++) {
        const t = performance.now();
        for (const e of events) last = symbolicate(e, () => pm);
        best = Math.min(best, performance.now() - t);
      }
      expect(best).toBeLessThan(400);
      const f = last!.frames!.at(-1)!.frames.at(-1)!;
      // The bound changes nothing but a NUL-filled bound: the same text as `safeText` over the whole line.
      expect(f.context_line).toBe(line === nulHeavy || line === nulLed ? FILTERED : safeText(line, SOURCEMAP_LIMITS.lineChars));
      expect(f.context_line).not.toContain("sk-ant");
      expect(f.pre_context).toHaveLength(5);
      expect(f.post_context).toHaveLength(5);
    }
  });

  test("NULs that end the bound right on a split card's separator do not hide that its digits go on", () => {
    // 1200 characters read; cleaned, 601: 14 of the card's characters end the 600 pre-cut, and only its space is after it.
    const emails = "alice.smith@example.com ".repeat(24);
    const seen = `${emails}${"y".repeat(600 - emails.length - 15)} 4111 1111 1111 `;
    expect(seen.length).toBe(601);
    const line = `${"\u0000".repeat(1200 - seen.length)}${seen}1111 thanks`;
    const pm = parseMap(posMap(line, [[0, 0]]), "77777777-7777-7777-7777-777777777777", "fl_test");
    const f = symbolicate(ev({ exception: { values: [exc([at(1)])] } }), () => pm).frames![0]!.frames[0]!;
    expect(f.context_line).toBe(FILTERED);
  });

  test("P3-16: two functions on one original line get their own names whichever frame arrives first; the v2 hash is order-free", async () => {
    const content = "function alpha() { return a.b; } function beta() { return c.d; }\n";
    const text = posMap(content, [[0, content.indexOf("a.b")], [0, content.indexOf("c.d")]]);
    const one = (line: number) => ev({ exception: { values: [exc([at(line)], "TypeError")] } });
    const run = async (order: number[]) => {
      const pm = parseMap(text, "66666666-6666-6666-6666-666666666666", "fl_test");
      const out: Record<number, { fn: string | undefined; hash: string }> = {};
      for (const line of order) {
        const e = one(line);
        const r = symbolicate(e, () => pm);
        out[line] = { fn: r.frames![0]!.frames[0]!.function, hash: (await fingerprint(withSymbolicated(e, r.frames), 2)).hash };
      }
      return out;
    };
    const ab = await run([1, 2]);
    const ba = await run([2, 1]);
    expect(ab).toEqual(ba);
    expect([ab[1]!.fn, ab[2]!.fn]).toEqual(["alpha", "beta"]);
    expect(ab[1]!.hash).not.toBe(ab[2]!.hash);
    // Positions between the same two braces share one memo entry.
    const pm = parseMap(posMap(content, [[0, content.indexOf("return a")], [0, content.indexOf("a.b")]]), "77777777-7777-7777-7777-777777777777", "fl_test");
    symbolicate(ev({ exception: { values: [exc([at(1), at(2)])] } }), () => pm);
    expect(pm.fns.size).toBe(1);
  });

  test("P3-17: an upload whose estimate is over half the cache is refused `too_large`, naming it; two maps at the limit both stay warm", () => {
    const most = SOURCEMAP_LIMITS.cacheBytes / 2;
    const unit = "function f() { return value + 1; }\n";
    const text = (k: number) => posMap(unit.repeat(k), [[0, unit.indexOf("value")]]);
    const cost = (k: number) => {
      const t = text(k);
      const c = mapCost(t.length, JSON.parse(t));
      return c.parsed + c.growth;
    };
    // Linear in k: the largest k at the limit.
    const [c1, c2] = [cost(1000), cost(2000)];
    const k = Math.floor(1000 + (most - c1) / ((c2 - c1) / 1000));
    expect(cost(k)).toBeLessThanOrEqual(most);
    expect(validateMap(text(k)).ok).toBe(true);
    const over = validateMap(text(k + 1000));
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.problem).toBe("too_large");
      expect(over.detail).toMatch(/estimated \d+ MB parsed; at most 48 MB/);
    }
    // The text alone is far under the 16 MB upload cap: the estimate is what refuses it.
    expect(text(k + 1000).length).toBeLessThan(SOURCEMAP_LIMITS.mapBytes);
    const c = new MapCache();
    const ids = ["88888888-8888-8888-8888-888888888888", "99999999-9999-9999-9999-999999999999"];
    const maps = ids.map((id) => parseMap(text(k), id, "fl_test"));
    for (const m of maps) c.put("p", m);
    // Each used as hard as symbolication can (every line's offsets, its braces, names), then charged.
    for (const m of maps) symbolicate(ev({ exception: { values: [exc(Array.from({ length: 30 }, () => at(1)))] } }), () => m);
    c.settle();
    for (const id of ids) expect(c.get("p", id)).toBeDefined();
    expect(c.bytes).toBeLessThanOrEqual(SOURCEMAP_LIMITS.cacheBytes);
  });

  test("P3-18: runtime pseudo-frames are never a v2 group: two unrelated TypeErrors in forEach callbacks of one bundle stay two", async () => {
    // As @sentry/browser sends them: every frame in_app, the callback's caller a runtime frame (V8 `<anonymous>`,
    // JSC / SpiderMonkey `[native code]`, old V8 `native`, or no file at all). Mue's own SDK marks these not in-app.
    const bundle = (colno: number) => ({ filename: "https://shop.example/assets/index-Ab3dE9xQ12.js", abs_path: "https://shop.example/assets/index-Ab3dE9xQ12.js", lineno: 1, colno, function: "?", in_app: true });
    for (const pseudo of [{ filename: "<anonymous>", function: "Array.forEach" }, { filename: "[native code]", function: "forEach" }, { filename: "native", function: "Array.forEach" }, { function: "Array.forEach" }]) {
      const make = (colno: number, value: string) => ev({ exception: { values: [{ type: "TypeError", value, stacktrace: { frames: [bundle(999), { ...pseudo, in_app: true }, bundle(colno)] } }] } });
      const a = make(2345, "Cannot read properties of undefined (reading 'price')");
      const b = make(8810, "items.map is not a function");
      expect(components(a, 2)).toEqual(["type:TypeError", "value:Cannot read properties of undefined (reading <str>)"]);
      expect((await fingerprint(a, 2)).hash).not.toBe((await fingerprint(b, 2)).hash);
    }
    // A pseudo-frame among real ones is skipped; one with a module (a Python or Node module frame) is kept.
    const own = ev({ exception: { values: [{ type: "E", stacktrace: { frames: [{ filename: "src/a.ts", function: "a", in_app: true }, { filename: "<anonymous>", function: "Array.forEach", in_app: true }, { module: "app.jobs", function: "run", in_app: true }] } }] } });
    expect(components(own, 2)).toEqual(["type:E", "frame:src/a.ts:a", "frame:app.jobs:run"]);
    // v1 is unchanged: it still groups by every frame.
    expect(components(own, 1)).toContain("frame:<anonymous>:Array.forEach");
  });

  test("P3-20: one frame and context budget per event, from the primary (last) exception backwards; causes past it stay as sent", () => {
    const pm = parseMap(posMap("function f() {\n  return 1;\n}\n", [[1, 2]]), "12121212-1212-1212-1212-121212121212", "fl_test");
    const e = ev({ exception: { values: Array.from({ length: 10 }, () => exc(Array.from({ length: 30 }, () => at(1)))) } });
    let asked = 0;
    const r = symbolicate(e, () => (asked++, pm));
    expect(asked).toBe(SOURCEMAP_LIMITS.frames);
    expect(r.status).toBe("ok");
    const xs = r.frames!;
    expect(xs).toHaveLength(10);
    expect(xs[9]!.frames.every((f) => f.mapped)).toBe(true);
    expect(xs.slice(0, 9).every((x) => x.frames.every((f) => !f.mapped))).toBe(true);
    expect(xs.flatMap((x) => x.frames).filter((f) => f.context_line !== undefined)).toHaveLength(SOURCEMAP_LIMITS.contextFrames);
    // A short primary exception leaves the rest of the budget to its cause, innermost first.
    const short = ev({ exception: { values: [exc(Array.from({ length: 40 }, () => at(1))), exc(Array.from({ length: 12 }, () => at(1)))] } });
    expect(firstLooked(short)).toEqual([22, 0]);
    expect(lookedAt(short)).toHaveLength(SOURCEMAP_LIMITS.frames);
    const rs = symbolicate(short, () => pm).frames!;
    expect([rs[0]!.frames.filter((f) => f.mapped).length, rs[1]!.frames.filter((f) => f.mapped).length]).toEqual([18, 12]);
    expect(rs[0]!.frames.slice(22).every((f) => f.mapped)).toBe(true);
  });
});

describe("council fix round 3 (P3-24)", () => {
  // Real stacks: Node 24.19 running a one-line bundle `index-Ab3dE9xQ12.js` (the file path replaced by its URL). Each
  // throw site is awaited inside `Promise.all`, so V8 adds the async frame `at async Promise.all (index 0)`.
  const F = "https://shop.example/assets/index-Ab3dE9xQ12.js";
  const CART = `TypeError: Cannot read properties of undefined (reading 'price')\n    at cartTotal (${F}:1:55)\n    at async Promise.all (index 0)\n    at async loadCart (${F}:1:154)`;
  const PROFILE = `TypeError: u.tags.map is not a function\n    at renderProfile (${F}:1:118)\n    at async Promise.all (index 0)\n    at async loadProfile (${F}:1:218)`;
  const asEvent = (stack: string, frames: object[]) =>
    ev({ exception: { values: [{ type: "TypeError", value: stack.split("\n")[0]!.slice("TypeError: ".length), stacktrace: { frames } }] } });

  test("P3-24: `Promise.all (index 0)` is a runtime pseudo-frame: two unrelated minified TypeErrors under it are two v2 groups", async () => {
    for (const parse of [parseStack, (s: string) => defaultStackParser(s)]) {
      const [cart, profile] = [CART, PROFILE].map((s) => asEvent(s, parse(s)));
      // Both SDKs give the async frame the file `index 0`, in-app.
      expect(cart!.exception!.values![0]!.stacktrace!.frames).toContainEqual(expect.objectContaining({ filename: "index 0", in_app: true }));
      expect(components(cart!, 2)).toEqual(["type:TypeError", "value:Cannot read properties of undefined (reading <str>)"]);
      expect((await fingerprint(cart!, 2)).hash).not.toBe((await fingerprint(profile!, 2)).hash);
      // v1 is unchanged: it still groups by every frame, the async one included.
      expect(components(cart!, 1)).toContain(`frame:index 0:${parse === parseStack ? "Promise.all" : "async Promise.all"}`);
    }
  });
});

describe("council fix round 5 (P3-40, P3-41)", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const at = (line: number) => ({ filename: FILE, abs_path: FILE, lineno: line, colno: 1, in_app: true });

  test("P3-40: a 1 MB sourceRoot × 1000 sources is ignored at parse: nothing it holds is kept, a null source gets a short name", () => {
    const root = "r".repeat(2 ** 20);
    const sources = [null, ...Array.from({ length: 999 }, (_, i) => `src/s${i}.ts`)];
    const text = JSON.stringify({ version: 3, sourceRoot: root, sources, names: [], mappings: "AAAA" });
    // On `c69319a3` trace-mapping prefixed the root to every source: ~1 GB of resolved paths for this map.
    const t = performance.now();
    const pm = parseMap(text, "66666666-6666-6666-6666-666666666666", "fl_test");
    expect(performance.now() - t).toBeLessThan(1000);
    expect(JSON.stringify(pm).length).toBeLessThan(2 * (text.length - root.length));
    const f = symbolicate(ev({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [at(1)] } }] } }), () => pm).frames![0]!.frames[0]!;
    expect(f.mapped).toBe(true);
    expect(f.filename.length).toBeLessThan(SOURCEMAP_LIMITS.entryChars);
    expect(f.filename).not.toContain("rrrr");
  });

  test("P3-41: a frame whose segment names an out-of-range source stays as sent; the other frames are mapped", () => {
    // Line 1 → source 0; line 2 → source 5 of a map with one source.
    const pm = parseMap(JSON.stringify({ version: 3, sources: ["src/a.ts"], names: [], mappings: "AAAA;AKAA" }), "77777777-7777-7777-7777-777777777777", "fl_test");
    const r = symbolicate(ev({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [at(2), at(1)] } }] } }), () => pm);
    const [bad, good] = r.frames![0]!.frames;
    expect(bad).toEqual({ filename: FILE, lineno: 2, colno: 1, in_app: true, mapped: false });
    expect(good).toMatchObject({ filename: "src/a.ts", lineno: 1, mapped: true });
  });
});

describe("PR #326 fix round 2: private keys in a context window", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const BEGIN = "-----BEGIN RSA PRIVATE KEY-----";
  const END = "-----END RSA PRIVATE KEY-----";
  /** The window of a frame at the source's first line. */
  const windowOf = (lines: string[], eol = "\n") => {
    const pm = parseMap(JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: [lines.join(eol)], names: [], mappings: "AAAA" }), "99999999-9999-9999-9999-999999999999", "fl_test");
    const f = symbolicate(ev({ exception: { values: [{ type: "E", value: "x", stacktrace: { frames: [{ filename: FILE, abs_path: FILE, lineno: 1, colno: 1, in_app: true }] } }] } }), () => pm).frames![0]!.frames[0]!;
    return [f.context_line, ...f.post_context!];
  };

  test("only what is between the markers goes: text around them, two keys on a line and CRLF lines are kept", () => {
    expect(windowOf([`a ${BEGIN}x${END} b ${BEGIN}y${END} c`, "d"])).toEqual([`a ${FILTERED} b ${FILTERED} c`, "d"]);
    for (const eol of ["\n", "\r\n"]) expect(windowOf(["a", `b ${BEGIN}`, "MIIE", `${END} c`, "d"], eol)).toEqual(["a", `b ${FILTERED}`, FILTERED, `${FILTERED} c`, "d"]);
  });

  test("a key that ends past the window is filtered to its edge; a marker past the window changes nothing in it", () => {
    expect(windowOf(["a", BEGIN, "M1", "M2", "M3", "M4", "M5", END])).toEqual(["a", ...Array(5).fill(FILTERED)]);
    expect(windowOf(["a", "b", "c", "d", "e", "f", END, BEGIN])).toEqual(["a", "b", "c", "d", "e", "f"]);
  });
});

describe("PR #326 fix round 3: a source full of private-key markers", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const BEGIN = "-----BEGIN PRIVATE KEY-----";
  const END = "-----END PRIVATE KEY-----";
  /** A map whose generated 1:1 is column `col` of the source's line `line` (0-based). */
  const mapOf = (content: string, line: number, col: number) => {
    const text = posMap(content, [[line, col]]);
    return { pm: parseMap(text, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "fl_test"), cost: mapCost(text.length, JSON.parse(text)) };
  };
  const event = () => ev({ exception: { values: [{ type: "E", value: "x", stacktrace: { frames: Array.from({ length: 30 }, () => ({ filename: FILE, abs_path: FILE, lineno: 1, colno: 1, in_app: true })) } }] } });
  const last = (pm: ReturnType<typeof parseMap>) => symbolicate(event(), () => pm).frames![0]!.frames.at(-1)!;
  const ms = (f: () => unknown) => {
    const t = performance.now();
    f();
    return performance.now() - t;
  };

  // On `0e5211fe` each window walked every marker before it and built the whole line before the cut.
  test("a warm window's cost depends on neither the markers nor the line's length: 20 events cost at most 3× a plain line's", () => {
    const pair = `${BEGIN}${END}`;
    const lines = {
      small: pair.repeat(60) + "x",
      dense: pair.repeat(400) + "x",
      huge: pair.repeat(20_000) + "x",
      // Under the cap, long text between and after the keys: the line must not be joined whole before the cut.
      sparse: `${pair}${"word ".repeat(5_000)}`.repeat(40),
    };
    const warm = (line: string) => {
      const { pm } = mapOf(Array.from({ length: 11 }, () => line).join("\n"), 5, line.length - 1);
      return { context: last(pm).context_line, cost: () => cpuMs(() => { for (let i = 0; i < 20; i++) last(pm); }) };
    };
    const plain = warm("word ".repeat(20_000));
    for (const [name, line] of Object.entries(lines)) {
      const { context, cost } = warm(line);
      // CPU time, best of 3, in turn with the plain line, so a loaded host slows both. `sparse` is ~1.7× idle; without
      // the cap, the memo or the cut, the worst line is 6× or more.
      let [best, base] = [Infinity, Infinity];
      for (let i = 0; i < 3; i++) [base, best] = [Math.min(base, plain.cost()), Math.min(best, cost())];
      expect({ name, times: best / base > 3 ? best / base : 0 }).toEqual({ name, times: 0 });
      expect(context).toStartWith(FILTERED);
    }
  }, 60_000);

  test("the first event on a fresh map: 5 MB of markers are read once, up to the cap, and the cache is charged no more than the estimate", () => {
    const line = `${BEGIN}${END}`.repeat(100_000);
    const { pm, cost } = mapOf(line, 0, line.length - 1);
    const before = pm.bytes;
    expect(ms(() => last(pm))).toBeLessThan(500);
    expect(pm.keys.get(0)!.length).toBeLessThanOrEqual(2 * SOURCEMAP_LIMITS.keyMarks + 2);
    expect(pm.bytes - before).toBeLessThanOrEqual(cost.growth);
  });

  test("at the cap a source reads as before; one marker past it every context line is filtered, plain ones too", () => {
    const source = (markers: number) => ["a", `b ${BEGIN}MIIE${END} c`, ...Array.from({ length: 10 }, () => "d"), BEGIN.repeat(markers - 2)].join("\n");
    const win = (markers: number) => {
      const f = last(mapOf(source(markers), 0, 0).pm);
      return [f.context_line, ...f.post_context!];
    };
    expect(win(SOURCEMAP_LIMITS.keyMarks)).toEqual(["a", `b ${FILTERED} c`, "d", "d", "d", "d"]);
    expect(win(SOURCEMAP_LIMITS.keyMarks + 1)).toEqual(Array(6).fill(FILTERED));
  });

  test("a line cut early reads as the whole line cut: keys around the bound, CRLF", () => {
    for (const n of [280, 1190, 1200, 1201, 5000]) for (const eol of ["\n", "\r\n"]) {
      const text = "word ".repeat(1000).slice(0, n);
      const f = last(mapOf(["a", `${text}${BEGIN}MIIE${END} tail ${"z ".repeat(n)}`, "b"].join(eol), 1, 0).pm);
      expect(f.context_line).toBe(safeText(`${text}${FILTERED} tail ${"z ".repeat(n)}`, SOURCEMAP_LIMITS.lineChars));
      expect([f.pre_context, f.post_context]).toEqual([["a"], ["b"]]);
    }
  });
});

describe("PR #326 fix round 4: frames that each map to another position (no memo between them)", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const EVENTS = 100;
  const PER_EVENT = SOURCEMAP_LIMITS.frames;
  const at = (line: number) => ({ filename: FILE, abs_path: FILE, lineno: line, colno: 1, in_app: true });
  const event = (frames: ReturnType<typeof at>[]) => ev({ exception: { values: [{ type: "E", value: "x", stacktrace: { frames } }] } });
  /** 100 events × 30 frames, each frame on its own generated line. */
  const EVENTS_APART = Array.from({ length: EVENTS }, (_, e) => event(Array.from({ length: PER_EVENT }, (_, i) => at(e * PER_EVENT + i + 1))));
  /** CPU time, best of 3, each on a fresh map (its memos empty); the source's own indexes are built before the clock starts. */
  const best = (text: string) => {
    let ms = Infinity;
    let pm!: ParsedMap;
    for (let run = 0; run < 3; run++) {
      pm = parseMap(text, "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "fl_test");
      symbolicate(EVENTS_APART[0]!, () => pm, 0);
      ms = Math.min(ms, cpuMs(() => {
        for (const e of EVENTS_APART) expect(symbolicate(e, () => pm, 0).status).toBe("ok");
      }));
    }
    return { ms, pm };
  };

  // On `cf64ab59` each frame walked back over up to 50,000 braces: 1.9 s nested and 420 ms flat, 58× and 13× the plain
  // functions' 33 ms; bounded, 53 and 92 ms. In CPU time a flat walk is at most 3.5× bounded, on a loaded host too, and
  // at least 13× unbounded; a nested one 1× and 50×.
  test("a walk to the enclosing function is bounded, nested or flat: 3000 positions cost at most 7× as many in plain functions", () => {
    const n = EVENTS * PER_EVENT;
    /** The last 3000 repeats of `unit`, a position in each. */
    const mapOf = (unit: string, repeats: number) => {
      const text = posMap(unit.repeat(repeats), Array.from({ length: n }, (_, i): [number, number] => [0, (repeats - n + i) * unit.length + unit.length - 1]));
      expect(validateMap(text).ok).toBe(true);
      return text;
    };
    const plain = best(mapOf("function f(){ x }", n));
    expect(plain.pm.fns.size).toBe(n);
    for (const [name, unit, repeats] of [["nested", "{", 60_000], ["flat", "{}", 60_000]] as const) {
      const { ms, pm } = best(mapOf(unit, repeats));
      expect(pm.fns.size).toBe(n);
      expect({ name, times: ms / plain.ms > 7 ? ms / plain.ms : 0 }).toEqual({ name, times: 0 });
    }
  }, 60_000);

  // On `cf64ab59` each frame compared its source with every one before it: 660–840 ms against 175 ms for the first ones.
  test("a frame's source is read from its segment, not searched for: the last of 5000 long sources cost at most 2× the first", () => {
    const sources = Array.from({ length: SOURCEMAP_LIMITS.sources }, (_, i) => `src/${"d".repeat(1000)}/s${String(i).padStart(4, "0")}.ts`);
    const n = EVENTS * PER_EVENT;
    /** Generated line `i` is line `i` of one of the 30 sources from `from`. */
    const mapOf = (from: number) => {
      const idx = (i: number) => from + (i % PER_EVENT);
      const mappings = Array.from({ length: n }, (_, i) => `A${vlq(idx(i) - (i ? idx(i - 1) : 0))}${vlq(i ? 1 : 0)}A`).join(";");
      const text = JSON.stringify({ version: 3, sources, names: [], mappings });
      expect(validateMap(text).ok).toBe(true);
      return text;
    };
    const first = best(mapOf(0));
    const last = best(mapOf(SOURCEMAP_LIMITS.sources - PER_EVENT));
    expect(last.ms / first.ms).toBeLessThan(2);
  }, 60_000);

  test("the bounds are exact: 20 unnamed blocks or 5000 braces, the function's own included", () => {
    const at = (src: string) => enclosingFunction(src, src.length, codeBraces(src));
    expect(at(`function f() ${"{".repeat(20)}`)).toBe("f");
    expect(at(`function f() ${"{".repeat(21)}`)).toBeNull();
    expect(at(`function f() {${"{}".repeat(2499)}`)).toBe("f");
    expect(at(`function f() {${"{}".repeat(2500)}`)).toBeNull();
  });

  test("two sources of one name each keep their own text", () => {
    const text = JSON.stringify({ version: 3, sources: ["a.ts", "a.ts"], sourcesContent: ["function one() { x }", "function two() { x }"], names: [], mappings: "AAAgB;ACAA" });
    const pm = parseMap(text, "cccccccc-cccc-cccc-cccc-cccccccccccc", "fl_test");
    const frames = symbolicate(event([at(1), at(2)]), () => pm).frames![0]!.frames;
    expect(frames.map((f) => [f.function, f.context_line])).toEqual([["one", "function one() { x }"], ["two", "function two() { x }"]]);
  });
});

describe("PR #326 fix round 5: names from the header itself, and per-frame steps that read each character once", () => {
  const nameAt = (src: string) => enclosingFunction(src, src.indexOf("X"), codeBraces(src));
  const long = "word ".repeat(100);
  test.each<[string, string, string | null]>([
    ["a property before the function's own", `f({ name: "x", onClick: (e) => { X } })`, "onClick"],
    ["a comment with a colon above a const", "/** Remove a worktree that holds nothing: no commits, no files. */\nconst dropWorktree = async (wt) => { X }", "dropWorktree"],
    ["a comment with a URL above a class field", "class C {\n  /** @see https://hono.dev/docs */\n  request = (a, b) => { X };\n}", "request"],
    ["a line comment above a property", "const o = {\n  a: 1,\n  // note: this one\n  save: () => { X },\n};", "save"],
    ["a comment longer than the header", `const o = {\n  /* ${long} */\n  save() { X },\n};`, "save"],
    ["a return type with braces", "async function load(id: string): Promise<{ ok: boolean; rows: Map<string, number> }> { X }", "load"],
    ["a function type as the return type", "make(a: number): (b: string) => void { X }", "make"],
    ["a typed const", "const h: (e: Event) => void = (e) => { X };", "h"],
    ["a generic arrow", "const id = async <T,>(x: T): Promise<T> => { X };", "id"],
    ["one bare parameter", "const twice = n => { X };", "twice"],
    ["a generator, a private method, a name past ASCII", "class C { async *#café() { X } }", "#café"],
    ["a method after a field with no semicolon", "class C {\n  n = 1\n\n  notify(a: A) { X }\n}", "notify"],
    ["a parameter's type literal", "function show(o: { a: string; b: () => void }) { X }", "show"],
    ["an object literal in a ternary is no function", "function outer() { return a ? f(x) : { b: X }; }", "outer"],
    ["a function in a ternary has no name", "function outer() { return a ? f(x) : function () { X }; }", "outer"],
    ["an arrow in a ternary, on its own line", "function outer() {\n  return a\n    ? b\n    : () => { X };\n}", "outer"],
    ["a case's block", "function outer() { switch (true) { case f(x): { X } } }", "outer"],
    ["a comparison is no type", "function outer() { g(x); if (a > b) { X } }", "outer"],
    ["a class made by a call", "function outer() { return class A extends f(B) { y = X }; }", "outer"],
    ["a member assigned", "a.b = () => { X };", null],
    ["a name cut by the header's bound", `function ${"n".repeat(500)}() { X }`, null],
  ])("%s", (_, src, name) => expect(nameAt(src)).toBe(name));

  test("name candidates are the 8 shortest suffixes with a directory, up to the first that is no valid name", () => {
    expect(nameCandidates(`https://a.example/${"d/".repeat(400)}m.js`)).toEqual(Array.from({ length: 8 }, (_, i) => `${"d/".repeat(8 - i)}m.js`));
    expect(nameCandidates("https://a.example/a/b c/d/m.js")).toEqual(["d/m.js"]);
    expect(nameCandidates("https://a.example/a/m.js?x\ny")).toEqual(["a/m.js"]);
  });

  test("the source root is the last one before an empty part, as before", () => {
    expect(["/srv/x/src/lib/a.ts", "C:\\app\\src\\a.ts", "/src//lib/a.ts", "x/src/a.ts", "/srv/src", "/a/b/c.ts?q\n/src/d.ts"].map(normalizeFilename))
      .toEqual(["lib/a.ts", "src/a.ts", "src//lib/a.ts", "x/src/a.ts", "/srv/src", "/a/b/c.ts"]);
  });

  // The regex it replaced took 0.2 ms a path (400 ms here): 5 times the loop.
  test("a path of 480 parts costs little on every frame grouping reads", () => {
    let best = Infinity;
    for (let run = 0; run < 5 && best >= 200; run++) {
      const t = performance.now();
      for (let i = 0; i < 2000; i++) normalizeFilename(`${"/a".repeat(480)}/${i}.js`);
      best = Math.min(best, performance.now() - t);
    }
    expect(best).toBeLessThan(200);
  });

  test("a run of segments at one column: every lookup as trace-mapping answers it", () => {
    // Columns 0, 4 (five times), 8 (twice), 12; each segment on its own original line.
    const mappings = [0, 4, 0, 0, 0, 0, 4, 0, 4].map((c, i) => `${vlq(c)}A${vlq(i ? 1 : 0)}A`).join(",");
    const text = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings });
    const tm = new TraceMap(text);
    const s = decodeMappings(mappings);
    for (let column = 0; column < 16; column++) {
      const p = originalPositionFor(tm, { line: 1, column });
      expect(originalPosition(s, 1, column)).toMatchObject({ source: 0, line: p.line!, column: p.column! });
    }
  });
});

describe("P4-14: a map's segments in two typed arrays, read as trace-mapping reads them", () => {
  /** Every segment and `probes` lookups of `mappings`, against trace-mapping; false when not compared. */
  function compare(mappings: string, probes: number, rnd: () => number): boolean {
    const tm = new TraceMap({ version: 3, sources: [], names: [], mappings } as never);
    const theirs = decodedMappings(tm) as unknown as number[][][];
    // Generated columns past -2^31 are one column here, so their order differs: no frame has such a column.
    if (theirs.some((row) => row.some((g) => g[0]! < -(2 ** 31)))) return false;
    const s = decodeMappings(mappings);
    // A sum past 32 bits stops at the limit here (`B`, a minus zero, is -2^31 to both).
    const c = (n: number) => Math.max(-(2 ** 31), Math.min(2 ** 31 - 2, n));
    const at = (g: number[]) => (g.length === 1 ? null : { source: c(g[1]!), line: c(g[2]!) + 1, column: c(g[3]!), name: c(g[4] ?? -1) });
    const ours = theirs.map((row, l) => row.map((_, i) => {
      const [column, source, line, col, name] = s.at.subarray(5 * (s.lines[l]! + i), 5 * (s.lines[l]! + i + 1)) as unknown as number[];
      return [column, source === 2 ** 31 - 1 ? null : { source, line: line! + 1, column: col, name }];
    }));
    expect([mappings, s.lines.length - 1, s.lines.at(-1), ours]).toEqual([mappings, theirs.length, theirs.flat().length, theirs.map((row) => row.map((g) => [c(g[0]!), at(g)]))]);
    for (let i = 0; i < probes; i++) {
      const line = Math.floor(rnd() * (theirs.length + 1));
      const row = theirs[line] ?? [];
      const column = Math.max(0, (row[Math.floor(rnd() * row.length)]?.[0] ?? 0) + Math.floor(rnd() * 3) - 1);
      const g = traceSegment(tm, line, column) as unknown as number[] | null;
      expect([mappings.slice(0, 200), line, column, originalPosition(s, line + 1, column)]).toEqual([mappings.slice(0, 200), line, column, g && at(g)]);
    }
    return true;
  }
  let seed = 0x2a;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);

  test("a Bun bundle's map, and 4000 seeded strings: unsorted lines, empty and cut segments, fields with no comma, characters of no digit", () => {
    expect(compare((JSON.parse(bundle.map) as { mappings: string }).mappings, 2000, rnd)).toBe(true);
    let compared = 0;
    for (const units of ["AAAACCDDEFGIK,,,,,;;", "AACDEFgh+/,,;", "AACDg,;A! é\u0000"]) {
      for (let i = 0; i < 1334; i++) if (compare(Array.from({ length: Math.floor(rnd() * 24) }, () => units[Math.floor(rnd() * units.length)]).join(""), 4, rnd)) compared++;
    }
    expect(compared).toBeGreaterThan(3500);
  });

  test("a sum past 32 bits is no position: the frame is `bad_source`", () => {
    // Ten segments, each 2^30 source lines further.
    const pm = parseMap(JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: Array.from({ length: 10 }, (_, i) => `${vlq(i ? 4 : 0)}A${vlq(2 ** 30)}A`).join(",") }), "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", "fl_test");
    const f = { filename: "https://shop.example/assets/app-1a2b3c4d.js", lineno: 1, colno: 40, in_app: true };
    expect(symbolicate(ev({ exception: { values: [{ type: "E", stacktrace: { frames: [f] } }] } }), () => pm).status).toBe("bad_source");
  });

  test("hostile mappings of 400,000 characters decode, and look up, in one pass", () => {
    for (const unit of ["A", ";", ",", "g", "AAAA,", "CAAA,DAAA,", "AAAAA"]) {
      const m = unit.repeat(400_000 / unit.length);
      const t = performance.now();
      const s = decodeMappings(m);
      for (let i = 0; i < 1000; i++) originalPosition(s, 1, i);
      expect([unit, performance.now() - t < 500]).toEqual([unit, true]);
      // At most 20 bytes a segment, twice over when none is told apart by a comma.
      expect(s.at.byteLength).toBeLessThanOrEqual(20 * (m.length + 1));
    }
  });
});

describe("PR #326 fix round 6: regex literals, and parentheses in comments and strings, are not code", () => {
  const nameAt = (src: string) => enclosingFunction(src, src.indexOf("X"), codeBraces(src));
  test.each<[string, string, string | null]>([
    ["a backtick in a regex (src/web/speech.ts)", "function speakable(t) { return t.replace(/[#*`_>-]+/g, ' '); }\nfunction withDictation(h) { X }", "withDictation"],
    ["an open brace in a regex", "function f(s) { return s.replace(/\\{/g, ''); }\nsetTimeout(() => { X })", null],
    ["a close brace in a regex", "function f(s) { s.replace(/}/g, ''); if (s) { X } }", "f"],
    ["a slash in a regex's class", "function f(s) { return s.split(/[/`]/); }\nfunction g() { X }", "g"],
    ["a regex after a comment", "const all = [\n  /a`/, // the first one\n  /* and */ /b{/,\n];\nfunction g() { X }", "g"],
    ["a regex after a word", "function f(s) { return /`/.test(s); }\nfunction g() { X }", "g"],
    ["a regex in a template's `${}`", "function f(s) { return `a${/`{/.test(s)}b`; }\nfunction g() { X }", "g"],
    ["a division is no regex", "function f(a, b) { return a / b; } function g(a) { return (a) / 2; } function h() { X }", "h"],
    ["a division after `++`, `!` and a property named as a word", "function f(a) { return a++ / 2 + a! / 2 + a.in / 2; } function g() { X }", "g"],
    ["JSX closing tags", "function F() { return <p>{a}</p>; } function G() { return <b>/</b>; } function H() { X }", "H"],
    ["an unpaired `)` in a parameter's comment", "outer(1, function named(a /* 1) the first */, b) { X });", "named"],
    ["an unpaired `)` in a parameter's line comment", "function outer() {\n  call(\n    function named(\n      a, // 1) the first\n      b,\n    ) { X });\n}", "named"],
    ["an unpaired `(` in a string default", "function named(a = \":(\", b = '(') { X }", "named"],
    ["an unpaired `)` in a regex default", "function named(a = /\\)/) { X }", "named"],
    ["a case in parentheses", "function outer() { switch (a) {\n  case (A): { X }\n} }", "outer"],
    ["a case in parentheses with no `:` before the block", "function outer() { switch (a) { case (A) : { X } } }", "outer"],
  ])("%s", (_, src, name) => expect(nameAt(src)).toBe(name));

  // The first version of the regex rule looked back over the source from each `/`: 9.9 s for this input.
  test.each([["=/["], ["=/"], ["a /"], ["/ "], ["=/[\n"], ["(/*)*/"]])("%j 40,000 times is read in one pass", (unit) => {
    const src = unit.repeat(40_000);
    let best = Infinity;
    for (let run = 0; run < 5 && best >= 200; run++) {
      const t = performance.now();
      codeBraces(src);
      best = Math.min(best, performance.now() - t);
    }
    expect(best).toBeLessThan(200);
  });
});

describe("council fix round 6 (P3-48)", () => {
  // Sonnet's 168-byte map: on `b059cc93` trace-mapping took the upload itself as its decoder (`_decodedMemo` set), and
  // the next frame looped forever in `lowerBound`, hanging the process.
  const HOSTILE = '{"version":3,"sources":[],"names":[],"mappings":"","_decodedMemo":{"lastKey":0,"lastNeedle":0,"lastIndex":1e300},"_decoded":[{"1e+300":[0]}],"resolvedSources":["a.ts"]}';

  test("P3-48: an uploaded `_decodedMemo` or `_decoded` is never read: a frame at 1:1 is `no_map`", async () => {
    const pm = parseMap(HOSTILE, "88888888-8888-8888-8888-888888888888", "fl_test");
    expect({ ...pm, bytes: 0 }).toEqual({ ...parseMap('{"version":3,"sources":[],"names":[],"mappings":""}', pm.debugId, pm.fileKey), bytes: 0 });
    // The lookup runs in a child with a deadline: a regression is a synchronous infinite loop, which no test timeout in
    // this process could stop.
    const mod = join(import.meta.dir, "../src/telemetry/sourcemap.ts");
    const code = `import { parseMap, symbolicate } from ${JSON.stringify(mod)};
const pm = parseMap(${JSON.stringify(HOSTILE)}, "88888888-8888-8888-8888-888888888888", "fl_test");
const f = { filename: "https://shop.example/assets/app-1a2b3c4d.js", lineno: 1, colno: 1, in_app: true };
const e = { event_id: "0".repeat(32), timestamp: 1, platform: "javascript", level: "error", exception: { values: [{ type: "E", stacktrace: { frames: [f] } }] } };
console.log(JSON.stringify({ status: symbolicate(e, () => pm).status }));`;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ signal: child.signalCode, code: child.exitCode, err }).toEqual({ signal: null, code: 0, err: "" });
    expect(JSON.parse(out.trim())).toEqual({ status: "no_map" });
  }, 20_000);
});
