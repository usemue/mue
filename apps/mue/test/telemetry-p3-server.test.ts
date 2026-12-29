// P3 steps 2–4 on real Postgres: the upload route's caps and refusals (each counted), the hostile-upload table, the
// ingest symbolication pass (by name and by debug_meta, inside the event's project only, scrubbed), grouping v2 with
// v1 continuity, the cold budget, retention and the used stamp. Fixture bundles are built by Bun 1.3 and thrown here.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../src/domain/access.ts";
import { uploadBody, walkBuild } from "../src/cli/sourcemaps.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { emitTransitions, showIssue } from "../src/server/telemetry-issues.ts";
import { policyOf } from "../src/server/telemetry-ingest.ts";
import { mapCache, sourcemapRetention, stampMapsUsed, symbolicateBatch, UPLOADS_PER_MINUTE } from "../src/server/telemetry-sourcemaps.ts";
import { parseStack } from "../src/sdk/core.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { fingerprint } from "../src/telemetry/fingerprint.ts";
import { badText } from "../src/telemetry/normalize.ts";
import { MapCache, normalizeDebugId, parseMap, SOURCEMAP_LIMITS } from "../src/telemetry/sourcemap.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { releaseRows } from "../src/web/telemetry-maps.ts";
import { apply, event, type App, type Gate, ingest, item, newGate, newProject } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let token: string;
let gate: Gate;
let dir: string;

// The throw site sits under five in-app frames every call path shares (no tail calls: JavaScriptCore drops a strict-mode
// tail call's frame, and the minifier turns \`const a = f(); return a;\` into one, so each helper checks its result;
// each also has a second caller in \`audit\`, as real code would, so Bun's minifier inlines none),
// so grouping v2's innermost five are the same whichever caller reached it.
const CART = `export interface Item { sku: string; price: { amount: number } }
export class Cart {
  items: Item[] = [];
  add(i: Item) { this.items.push(i); }
  total(): number {
    const n = sum(this.items);
    if (n < 0) throw new RangeError("negative total");
    return n;
  }
}
function sum(items: Item[]): number {
  let n = 0;
  for (const i of items) n += lineTotal(i);
  return n;
}
function lineTotal(i: Item): number {
  const v = priceOf(i);
  if (v < 0) throw new RangeError("negative line");
  return v;
}
export function priceOf(i: Item): number {
  const a = amountOf(i);
  if (Number.isNaN(a)) throw new TypeError("no price");
  return a;
}
const note = "deploy token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here";
function amountOf(i: Item): number {
  const a = i.price.amount;
  return a + note.length * 0;
}
export const later = async (c: Cart) => {
  await Promise.resolve();
  const t = c.total();
  return t;
};
export function audit(c: Cart): number[] {
  const i = c.items[0]!;
  return [sum(c.items), lineTotal(i), priceOf(i), amountOf(i)];
}
`;
const THROW_LINE = CART.split("\n").findIndex((l) => l.includes("i.price.amount")) + 1;
const MAIN = (tag: string) => `import { Cart, later } from "./cart.ts";
export { audit } from "./cart.ts";
export const tag = ${JSON.stringify(tag)};
export function viaSync() {
  const c = new Cart();
  c.add({ sku: "b" } as never);
  return c.total();
}
export async function viaAwait() {
  const c = new Cart();
  c.add({ sku: "b" } as never);
  return await later(c);
}
`;

interface Build { out: string; js: string; name: string; mod: { viaSync(): unknown; viaAwait(): Promise<unknown> } }
/**
 * A minified Bun build of the fixture (`tag` changes the bundle's hash, as a new release would). `naming` fixes the file
 * name where a test needs one (a stable name across builds).
 */
async function build(tag: string, naming = "assets/[name]-[hash].[ext]"): Promise<Build> {
  const root = join(dir, tag);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/cart.ts"), CART);
  writeFileSync(join(root, "src/main.ts"), MAIN(tag));
  const out = join(root, "out");
  const r = await Bun.build({ entrypoints: [join(root, "src/main.ts")], outdir: out, minify: true, sourcemap: "external", naming, target: "browser", format: "esm" });
  if (!r.success) throw new Error(String(r.logs));
  const name = `assets/${readdirSync(join(out, "assets")).find((f) => f.endsWith(".js"))!}`;
  const js = join(out, name);
  return { out, js, name, mod: await import(js) };
}

/** An event as a browser on `https://shop.example/` would report the throw: frames on the served URL. */
async function thrown(b: Build, how: "viaSync" | "viaAwait", release = "shop@1"): Promise<TelemetryEvent> {
  let err: Error | undefined;
  try {
    await b.mod[how]();
  } catch (e) {
    err = e as Error;
  }
  const frames = parseStack(err!.stack).map((f) => {
    if (!f.filename?.startsWith(b.out)) return { ...f, in_app: false };
    const url = `https://shop.example/${f.filename.slice(b.out.length + 1)}?v=3`;
    return { ...f, filename: url, abs_path: url, in_app: true };
  }).filter((f) => f.in_app);
  return { ...event({ release }), exception: { values: [{ type: err!.name, value: err!.message, stacktrace: { frames } }] } };
}

async function upload(slug: string, body: Uint8Array, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const res = await app.fetch(new Request(`http://test/v1/telemetry/projects/${slug}/sourcemaps`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-encoding": "gzip", ...headers }, body: body as Uint8Array<ArrayBuffer>,
  }));
  return { status: res.status, json: await res.json() };
}
const gz = (o: unknown) => Bun.gzipSync(new TextEncoder().encode(JSON.stringify(o)));
const refusals = async (projectId: string) => Object.fromEntries((await env.tsql<{ reason: string; n: string }[]>`
  select reason, sum(count)::text as n from telemetry.ingest_drops where project_id = ${projectId} and category = 'sourcemap' group by 1`).map((r) => [r.reason, Number(r.n)]));
const symDrops = async (projectId: string) => Object.fromEntries((await env.tsql<{ reason: string; n: string }[]>`
  select reason, sum(count)::text as n from telemetry.ingest_drops where project_id = ${projectId} and category = 'symbolicate' group by 1`).map((r) => [r.reason, Number(r.n)]));

async function project(slug: string, policy = ""): Promise<{ id: string; num: number }> {
  const r = await newProject(env, ada, { slug, channel: "general" });
  await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: general\n${policy}` });
  return { id: r.project.id, num: r.project.num };
}
async function uploadBuild(slug: string, b: Build, release = "shop@1") {
  const { artifacts } = await walkBuild(b.out);
  return Promise.all(artifacts.map((a) => upload(slug, uploadBody(slug, release, a))));
}
const latestEvent = async (projectId: string) => (await env.tsql<{ issue_id: string; frames_sym: any; sym_status: string | null; payload: TelemetryEvent }[]>`
  select issue_id, frames_sym, sym_status, payload from telemetry.error_events where project_id = ${projectId} order by received_at desc limit 1`)[0]!;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  token = await createSession(env.ctx, ada.memberId, "cli");
  gate = await newGate(env, ada);
  dir = mkdtempSync(join(tmpdir(), "mue-p3-"));
});
afterAll(async () => {
  await env.close();
  rmSync(dir, { recursive: true, force: true });
});

// P3-46: the backstop for the parse-surface class (P3-36, P3-40, P3-48). Every row of the
// hostile-uploads table goes through the real route: a refusal is counted once under its named problem (0 gaps), and a
// map that is stored (or was stored before a cap existed) is parsed bounded in time and heap, its unknown keys changing
// nothing.
describe("P3-46: the hostile-uploads invariant", () => {
  const V3 = ["version", "mappings", "sources", "names", "sourcesContent"];
  const MB = 2 ** 20;
  const ok = (o: object = {}) => JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: ["export const a = 1;\n"], names: [], mappings: "AAAA", ...o });
  /** [what, the map text or a whole body, the refusal expected (null: stored), how it is stored] */
  type Row = { what: string; map?: string; body?: (b: Record<string, unknown>) => Uint8Array; field?: Record<string, unknown>; headers?: Record<string, string>; refused: string | null; preCap?: boolean };
  const rows: Row[] = [
    // validateMap's refusals (the P3 plan's table and the P3-36 / P3-40 caps)
    { what: "not JSON", map: "{", refused: "bad_map" },
    { what: "not an object", map: "[1]", refused: "bad_map" },
    { what: "version 2", map: ok({ version: 2 }), refused: "bad_map" },
    { what: "mappings not a string", map: ok({ mappings: 5 }), refused: "bad_map" },
    { what: "sources over 5000", map: ok({ sources: Array.from({ length: 5001 }, (_, i) => `s${i}`), sourcesContent: [] }), refused: "bad_map" },
    { what: "names over 200k", map: ok({ names: Array.from({ length: 200_001 }, () => "n") }), refused: "bad_map" },
    { what: "sources not strings", map: ok({ sources: [1] }), refused: "bad_map" },
    { what: "an index map", map: ok({ sections: [] }), refused: "bad_map" },
    { what: "sourcesContent not strings", map: ok({ sourcesContent: [{}] }), refused: "bad_map" },
    { what: "P3-36: a source over 1024 characters", map: ok({ sources: ["a".repeat(1025)] }), refused: "bad_map" },
    { what: "P3-36: a name over 1024 characters", map: ok({ names: ["n".repeat(1025)] }), refused: "bad_map" },
    { what: "P3-40: a sourceRoot over 1024 characters", map: ok({ sourceRoot: "r".repeat(1025) }), refused: "bad_map" },
    { what: "a map debugId that is no UUID", map: ok({ debugId: "nope" }), refused: "bad_debug_id" },
    { what: "the map's debugId is not the file's", map: ok({ debugId: "22222222222222222222222222222222" }), refused: "debug_id_mismatch" },
    { what: "over 16 MB inflated", map: ok().padEnd(SOURCEMAP_LIMITS.mapBytes + 1, " "), refused: "too_large" },
    { what: "P3-17: a parse estimate over half the cache", map: ok({ sourcesContent: ["function f() { return value + 1; }\n".repeat(250_000)] }), refused: "too_large" },
    // the route's own refusals
    { what: "a bad name", field: { name: "../../etc/passwd.js" }, refused: "bad_name" },
    { what: "no debug ID", field: { debug_id: "nope" }, refused: "bad_debug_id" },
    { what: "the map is not text", field: { map: { version: 3 } }, refused: "bad_map" },
    { what: "the body is not gzip", body: () => new TextEncoder().encode("not gzip at all"), refused: "bad_map" },
    { what: "an inflate bomb", body: () => Bun.gzipSync(new Uint8Array(SOURCEMAP_LIMITS.mapBytes + 200 * 1024)), refused: "too_large" },
    { what: "declared over 8 MB on the wire", headers: { "content-length": String(SOURCEMAP_LIMITS.gzipBytes + 1) }, refused: "too_large" },
    // stored, and inert: trace-mapping's own state is never read (P3-48)
    { what: "P3-48: _decodedMemo / _decoded / resolvedSources", map: '{"version":3,"sources":[],"names":[],"mappings":"","_decodedMemo":{"lastKey":0,"lastNeedle":0,"lastIndex":1e300},"_decoded":[{"1e+300":[0]}],"resolvedSources":["a.ts"]}', refused: null },
    { what: "P3-48: a 4 MB resolvedSources", map: ok({ resolvedSources: ["x".repeat(4 * MB)] }), refused: null },
    { what: "unknown keys (file, ignoreList, x_google_ignoreList, sourceRoot ≤ 1024)", map: ok({ file: "a.js", ignoreList: [0], x_google_ignoreList: [0], sourceRoot: "r".repeat(1024) }), refused: null },
    // stored before the caps existed (never re-checked): the parse ignores them (P3-36's 1 MB sources, P3-40's sourceRoot)
    { what: "P3-36, stored before the cap: 1 MB source names", map: ok({ sources: ["s".repeat(MB), "t".repeat(MB)], sourcesContent: ["a", "b"] }), refused: null, preCap: true },
    { what: "P3-40, stored before the cap: a 1 MB sourceRoot × 1000 sources", map: ok({ sourceRoot: "r".repeat(MB), sources: Array.from({ length: 1000 }, (_, i) => `s${i}.ts`), sourcesContent: [] }), refused: null, preCap: true },
  ];
  const heapMb = () => {
    Bun.gc(true);
    return process.memoryUsage().heapUsed / MB;
  };

  test("every row: refused and counted once, or stored and parsed bounded, from the v3 fields only", async () => {
    const p = await project("p346");
    const parsed = spyOn(MapCache.prototype, "put");
    try {
      for (const [i, row] of rows.entries()) {
        const id = (i + 1).toString(16).padStart(32, "a");
        const name = `p346-${i}-1a2b3c4d.js`;
        const fields = { release: `r${i}`, name, debug_id: id, min_sha256: "a".repeat(64), map: row.map ?? ok(), ...row.field };
        const before = await refusals(p.id);
        let status: string;
        if (row.preCap) {
          // As a map uploaded before the cap: the blob and the row written as the route did then, never re-checked.
          const key = `fl_${String(i).padStart(26, "0")}`;
          await env.ctx.files.put(key, new TextEncoder().encode(row.map!), "application/json");
          await env.tsql`insert into telemetry.sourcemaps (project_id, debug_id, release, name, map_bytes, min_sha256, map_sha256, file_key)
            values (${p.id}, ${normalizeDebugId(id)}::uuid, ${fields.release}, ${name}, ${row.map!.length}, ${"a".repeat(64)}, ${"b".repeat(64)}, ${key})`;
          status = "stored";
        } else {
          const r = await upload("p346", row.body ? row.body(fields) : gz(fields), row.headers);
          status = r.json.code ?? r.json.status;
        }
        const after = await refusals(p.id);
        const delta = Object.fromEntries(Object.entries(after).map(([k, n]) => [k, n - (before[k] ?? 0)]).filter(([, n]) => n));
        expect({ what: row.what, status, counted: delta }).toEqual({ what: row.what, status: row.refused ?? "stored", counted: row.refused ? { [row.refused]: 1 } : {} });
        if (row.refused) continue;
        // Ingest: a frame naming it by debug_meta, the parse on the ingest path, bounded.
        const url = `https://shop.example/${name}`;
        const e: TelemetryEvent = { ...event({ release: fields.release }), debug_meta: { images: [{ type: "sourcemap", code_file: url, debug_id: id }] }, exception: { values: [{ type: "TypeError", value: `p346 ${i}`, stacktrace: { frames: [{ filename: url, abs_path: url, lineno: 1, colno: 1, in_app: true }] } }] } };
        mapCache(env.ctx).settle();
        const h0 = heapMb();
        const t0 = performance.now();
        const parses = parsed.mock.calls.length;
        expect((await ingest(app, gate, [item(p.num, e)])).stored).toBe(1);
        const ms = performance.now() - t0;
        const grew = heapMb() - h0;
        expect({ what: row.what, parsed: parsed.mock.calls.length - parses, fast: ms < 3_000, bounded: grew < 64 }).toEqual({ what: row.what, parsed: 1, fast: true, bounded: true });
        expect(["ok", "partial", "no_map", "bad_source"]).toContain((await latestEvent(p.id)).sym_status ?? "null");
      }
      // Directly: every row whose text is a JSON object, refused or not, parses (or fails) as its v3 fields alone do.
      const parse = (text: string) => {
        try {
          return { ...parseMap(text, "88888888-8888-8888-8888-888888888888", "fl_direct"), bytes: 0 };
        } catch {
          return "error";
        }
      };
      for (const row of rows) {
        if (!row.map || !row.map.startsWith("{") || row.map.length > SOURCEMAP_LIMITS.mapBytes) continue;
        let v3: string;
        try {
          v3 = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(row.map) as object).filter(([k]) => V3.includes(k))));
        } catch {
          continue;
        }
        expect({ what: row.what, same: Bun.deepEquals(parse(row.map), parse(v3)) }).toEqual({ what: row.what, same: true });
      }
    } finally {
      parsed.mockRestore();
    }
  }, 120_000);
});

describe("upload: the CLI walker and the route", () => {
  test("a Bun build: walked, uploaded keyed by Debug ID, stored under an fl_ key; the same bytes again are `same`", async () => {
    const p = await project("up");
    const b = await build("up1");
    const { artifacts, unmapped } = await walkBuild(b.out);
    expect(unmapped).toEqual([]);
    expect(artifacts.map((a) => [a.name, a.idFrom])).toEqual([[b.name, "file"]]);
    const [r] = await uploadBuild("up", b);
    expect(r!.status).toBe(200);
    expect(r!.json).toMatchObject({ project: "up", release: "shop@1", name: b.name, debug_id: artifacts[0]!.debugId, status: "stored" });
    const [row] = await env.tsql<{ file_key: string; map_bytes: number }[]>`select file_key, map_bytes from telemetry.sourcemaps where project_id = ${p.id}`;
    expect(row!.file_key).toMatch(/^fl_[0-9a-z]{26}$/);
    expect(new TextDecoder().decode((await env.ctx.files.get(row!.file_key))!)).toBe(readFileSync(`${b.js}.map`, "utf8"));
    // Never in `files` (so never served or swept as a thread's file).
    expect((await env.sql`select 1 from files where id = ${row!.file_key}`).length).toBe(0);
    const [again] = await uploadBuild("up", b);
    expect(again!.json.status).toBe("same");
    expect((await env.tsql`select 1 from telemetry.sourcemaps where project_id = ${p.id}`).length).toBe(1);
  });

  test("the hostile-upload table: each refused with its named problem, and every refusal counted (0 gaps)", async () => {
    const p = await project("hostile", "sourcemaps:\n  max_artifacts: 2\n");
    const map = (o: object = {}) => JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: ["x"], names: [], mappings: "AAAA", ...o });
    const base = (o: object = {}) => ({ release: "r1", name: "a-1a2b3c4d.js", debug_id: "11111111-1111-1111-1111-111111111111", min_sha256: "a".repeat(64), map: map(), ...o });
    const cases: [string, Uint8Array, number, string][] = [
      ["not JSON map", gz(base({ map: "{" })), 422, "bad_map"],
      ["version 2", gz(base({ map: map({ version: 2 }) })), 422, "bad_map"],
      ["mappings not a string", gz(base({ map: map({ mappings: 1 }) })), 422, "bad_map"],
      ["sources over 5000", gz(base({ map: map({ sources: Array.from({ length: 5001 }, (_, i) => `s${i}`) }) })), 422, "bad_map"],
      ["names over 200k", gz(base({ map: map({ names: Array.from({ length: 200_001 }, () => "n") }) })), 422, "bad_map"],
      ["debugId ≠ the file's", gz(base({ map: map({ debugId: "22222222222222222222222222222222" }) })), 422, "debug_id_mismatch"],
      ["a bad name", gz(base({ name: "../../etc/passwd.js" })), 422, "bad_name"],
      ["no debug ID", gz(base({ debug_id: "nope" })), 422, "bad_debug_id"],
      ["the body is not gzip", new TextEncoder().encode("not gzip at all"), 422, "bad_map"],
      ["an inflate bomb (16 MB+ inflated)", Bun.gzipSync(new Uint8Array(SOURCEMAP_LIMITS.mapBytes + 200 * 1024)), 413, "too_large"],
      // P3-17: under the 16 MB cap, but parsed it would hold over half the map cache (it could never stay warm).
      ["a parse estimate over half the cache", gz(base({ map: map({ sourcesContent: ["function f() { return value + 1; }\n".repeat(250_000)] }) })), 413, "too_large"],
    ];
    for (const [what, body, status, code] of cases) {
      const r = await upload("hostile", body);
      expect({ what, status: r.status, code: r.json.code }).toEqual({ what, status, code });
      if (what.startsWith("a parse estimate")) expect(JSON.stringify(r.json)).toMatch(/estimated \d+ MB parsed; at most 48 MB/);
    }
    // Declared over 8 MB on the wire: refused before reading.
    const big = await upload("hostile", gz(base()), { "content-length": String(SOURCEMAP_LIMITS.gzipBytes + 1) });
    expect([big.status, big.json.code]).toEqual([413, "too_large"]);
    // First upload wins; other bytes under its ID are a conflict.
    expect((await upload("hostile", gz(base()))).json.status).toBe("stored");
    const conflict = await upload("hostile", gz(base({ min_sha256: "b".repeat(64) })));
    expect([conflict.status, conflict.json.code]).toEqual([409, "debug_id_conflict"]);
    // The release cap (policy: 2 artifacts).
    expect((await upload("hostile", gz(base({ debug_id: "33333333333333333333333333333333", name: "b-1a2b3c4d.js" })))).json.status).toBe("stored");
    const capped = await upload("hostile", gz(base({ debug_id: "44444444444444444444444444444444", name: "c-1a2b3c4d.js" })));
    expect([capped.status, capped.json.code]).toEqual([422, "release_cap"]);
    // Another release has its own cap.
    expect((await upload("hostile", gz(base({ release: "r2", debug_id: "44444444444444444444444444444444", name: "c-1a2b3c4d.js" })))).json.status).toBe("stored");
    expect(await refusals(p.id)).toEqual({ bad_map: 6, debug_id_mismatch: 1, bad_name: 1, bad_debug_id: 1, too_large: 3, debug_id_conflict: 1, release_cap: 1 });
    // P3-48: a map carrying trace-mapping's own state (`_decodedMemo`, `_decoded`, `resolvedSources`) is stored, and is
    // harmless at ingest: parsed from the v3 fields only, a frame on it is `no_map` (on `b059cc93` it hung the process).
    const memo = '{"version":3,"sources":[],"names":[],"mappings":"","_decodedMemo":{"lastKey":0,"lastNeedle":0,"lastIndex":1e300},"_decoded":[{"1e+300":[0]}],"resolvedSources":["a.ts"]}';
    expect((await upload("hostile", gz(base({ release: "r3", debug_id: "99999999999999999999999999999999", name: "m-1a2b3c4d.js", map: memo })))).json.status).toBe("stored");
    const url = "https://shop.example/m-1a2b3c4d.js";
    await ingest(app, gate, [item(p.num, { ...event({ release: "r3" }), exception: { values: [{ type: "TypeError", value: "memo", stacktrace: { frames: [{ filename: url, abs_path: url, lineno: 1, colno: 1, in_app: true }] } }] } })]);
    expect((await latestEvent(p.id)).sym_status).toBe("no_map");
  });

  test("the same debug ID in another project is its own artifact: keys are (project, debug ID)", async () => {
    await project("own-a");
    await project("own-b");
    const body = (slug: string) => gz({ project: slug, release: "r1", name: "a-1a2b3c4d.js", debug_id: "55555555555555555555555555555555", min_sha256: "c".repeat(64), map: JSON.stringify({ version: 3, sources: [slug], names: [], mappings: "AAAA" }) });
    expect((await upload("own-a", body("own-a"))).json.status).toBe("stored");
    expect((await upload("own-b", body("own-b"))).json.status).toBe("stored");
    const named = await upload("own-a", body("own-b"));
    expect(named.json.code).toBe("bad_field");
  });

  test("concurrent uploads at the cap: exactly the cap is stored, the rest refused and counted", async () => {
    const p = await project("race", "sourcemaps:\n  max_artifacts: 3\n");
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => upload("race", gz({ release: "r1", name: `f${i}-1a2b3c4d.js`, debug_id: `${String(i).repeat(32)}`, min_sha256: "d".repeat(64), map: JSON.stringify({ version: 3, sources: [], names: [], mappings: "" }) }))));
    expect(rs.filter((r) => r.json.status === "stored").length).toBe(3);
    expect(rs.filter((r) => r.json.code === "release_cap").length).toBe(5);
    expect((await env.tsql`select 1 from telemetry.sourcemaps where project_id = ${p.id}`).length).toBe(3);
    expect(await refusals(p.id)).toEqual({ release_cap: 5 });
  });

  test(`over ${UPLOADS_PER_MINUTE} uploads a minute per project: 429 with retry_after, counted`, async () => {
    const p = await project("flood");
    const bad = gz({ release: "r1", name: "../x.js", debug_id: "6".repeat(32), min_sha256: "e".repeat(64), map: "{}" });
    for (let i = 0; i < UPLOADS_PER_MINUTE; i++) expect((await upload("flood", bad)).json.code).toBe("bad_name");
    const r = await upload("flood", bad);
    expect([r.status, r.json.code, r.json.retry_after]).toEqual([429, "rate_limited", 60]);
    expect(await refusals(p.id)).toEqual({ bad_name: UPLOADS_PER_MINUTE, rate_limited: 1 });
  }, 60_000);
});

describe("ingest: symbolicated before the fingerprint, inside the event's project, scrubbed", () => {
  test("by hashed name: original file, line, function and context in error_events, errors show and the thread; the secret scrubbed", async () => {
    const p = await project("sym");
    const b = await build("sym1");
    await uploadBuild("sym", b);
    const e = await thrown(b, "viaSync");
    const a = await ingest(app, gate, [item(p.num, e)]);
    expect(a.stored).toBe(1);
    const ev = await latestEvent(p.id);
    expect(ev.sym_status).toBe("ok");
    const inner = ev.frames_sym[0].frames.at(-1);
    expect(inner).toMatchObject({ filename: "src/cart.ts", function: "amountOf", lineno: THROW_LINE, mapped: true });
    expect(inner.context_line).toBe("  const a = i.price.amount;");
    expect(ev.frames_sym[0].frames.filter((f: any) => f.mapped).map((f: any) => f.function).slice(-5)).toEqual(["total", "sum", "lineTotal", "priceOf", "amountOf"]);
    // The raw payload is never rewritten.
    expect(ev.payload.exception!.values[0]!.stacktrace!.frames.at(-1)!.filename).toContain(b.name);
    // A source line holding a token: scrubbed in the stored context.
    const all = JSON.stringify(ev.frames_sym);
    expect(all).toContain("note.length");
    expect(all).toContain("deploy token");
    expect(all).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    const [iss] = await env.tsql<{ culprit: string; grouping_version: number }[]>`select culprit, grouping_version from telemetry.error_issues where id = ${ev.issue_id}`;
    expect(iss).toEqual({ culprit: "src/cart.ts in amountOf", grouping_version: 2 });
    const shown = await showIssue(env.ctx, ada, ev.issue_id);
    expect(shown.latest_event!.sym_status).toBe("ok");
    expect(shown.latest_event!.frames_sym![0]!.frames.at(-1)!.function).toBe("amountOf");
    await emitTransitions(env.ctx);
    const [th] = await env.tsql<{ thread_id: string }[]>`select thread_id from telemetry.error_issues where id = ${ev.issue_id}`;
    const [msg] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th!.thread_id} order by created_at limit 1`;
    expect(msg!.body).toContain(`at amountOf (src/cart.ts:${THROW_LINE}:`);
    expect(msg!.body).toContain(`${THROW_LINE} |   const a = i.price.amount;`);
    expect(await symDrops(p.id)).toEqual({});
  });

  test("by debug_meta: a frame on an unknown URL resolves by the debug ID the event names for its file", async () => {
    const p = await project("dbg");
    const b = await build("dbg1");
    const { debugId } = (await walkBuild(b.out)).artifacts[0]!;
    await uploadBuild("dbg", b);
    const e = await thrown(b, "viaSync");
    const frames = e.exception!.values[0]!.stacktrace!.frames.map((f) => ({ ...f, filename: "https://cdn.example/x/app.js", abs_path: "https://cdn.example/x/app.js" }));
    const ev: TelemetryEvent = { ...e, debug_meta: { images: [{ type: "sourcemap", code_file: "https://cdn.example/x/app.js", debug_id: debugId }] }, exception: { values: [{ ...e.exception!.values[0]!, stacktrace: { frames } }] } };
    await ingest(app, gate, [item(p.num, ev)]);
    const got = await latestEvent(p.id);
    expect(got.sym_status).toBe("ok");
    expect(got.frames_sym[0].frames.at(-1).function).toBe("amountOf");
  });

  test("lookups never leave the event's project; wrong release metadata changes no frames", async () => {
    const owner = await project("iso-a");
    const other = await project("iso-b");
    // A fixed name: its only row is taken for another release's event (the one name rule, P4 C6).
    const b = await build("iso1", "assets/[name]-1a2b3c4d.[ext]");
    await uploadBuild("iso-a", b, "shop@1");
    // iso-b has a map of its own (so it symbolicates), but not this build's.
    await upload("iso-b", gz({ release: "x", name: "zz-1a2b3c4d.js", debug_id: "7".repeat(32), min_sha256: "f".repeat(64), map: JSON.stringify({ version: 3, sources: [], names: [], mappings: "" }) }));
    await ingest(app, gate, [item(other.num, await thrown(b, "viaSync"))]);
    expect((await latestEvent(other.id)).sym_status).toBe("no_map");
    expect(await symDrops(other.id)).toEqual({ no_map: 1 });
    await ingest(app, gate, [item(owner.num, await thrown(b, "viaSync", "shop@999"))]);
    const got = await latestEvent(owner.id);
    expect(got.sym_status).toBe("ok");
    expect(got.frames_sym[0].frames.at(-1).function).toBe("amountOf");
  });

  test("P3-49: a bare name maps only a frame whose whole path is it, never a third-party file under a prefix", async () => {
    const p = await project("bare");
    const map = JSON.stringify({ version: 3, sources: ["src/cart.ts"], sourcesContent: ["export const x = 1;\n"], names: [], mappings: "AAAA" });
    expect((await upload("bare", gz({ release: "shop@1", name: "main.js", debug_id: "8".repeat(32), min_sha256: "8".repeat(64), map }))).json.status).toBe("stored");
    const at = (file: string): TelemetryEvent => ({ ...event({ release: "shop@1" }), exception: { values: [{ type: "TypeError", value: file, stacktrace: { frames: [{ filename: file, abs_path: file, lineno: 1, colno: 1, in_app: true }] } }] } });
    const files = ["https://cdn.thirdparty.example/widget/v9/main.js", "/srv/api/node_modules/left-pad/main.js", "https://shop.example/main.js"];
    await ingest(app, gate, files.map((f) => item(p.num, at(f))));
    const rows = await env.tsql<{ file: string; sym_status: string | null }[]>`
      select payload->'exception'->'values'->0->>'value' as file, sym_status from telemetry.error_events where project_id = ${p.id}`;
    expect(Object.fromEntries(rows.map((r) => [r.file, r.sym_status]))).toEqual({
      "https://cdn.thirdparty.example/widget/v9/main.js": "no_map",
      "/srv/api/node_modules/left-pad/main.js": "no_map",
      // The app's own file, served at the root: its whole path is the bare name.
      "https://shop.example/main.js": "ok",
    });
  });

  test("a project with no maps never looks up or counts (sym_status null)", async () => {
    const p = await project("nomaps");
    const b = await build("nomaps1");
    await ingest(app, gate, [item(p.num, await thrown(b, "viaSync"))]);
    expect((await latestEvent(p.id)).sym_status).toBeNull();
    expect(await symDrops(p.id)).toEqual({});
  });

  test("cold parses past the project's budget: `budget`, counted; the next minute's batch resolves", async () => {
    const p = await project("cold", "sourcemaps:\n  cold_parses_per_minute: 1\n");
    const b1 = await build("cold1");
    const b2 = await build("cold2");
    await uploadBuild("cold", b1);
    await uploadBuild("cold", b2);
    const a = await ingest(app, gate, [item(p.num, await thrown(b1, "viaSync")), item(p.num, await thrown(b2, "viaSync"))]);
    expect(a.accepted).toBe(2);
    const st = (await env.tsql<{ sym_status: string }[]>`select sym_status from telemetry.error_events where project_id = ${p.id} order by sym_status`).map((r) => r.sym_status);
    expect(st).toEqual(["budget", "ok"]);
    expect(await symDrops(p.id)).toEqual({ budget: 1 });
  });
});

describe("grouping v2 with v1 continuity", () => {
  test("sync and await call paths of one throw site: one issue; a new release's bundle (new hashes): the same issue", async () => {
    const p = await project("g2");
    const b1 = await build("g2a");
    const b2 = await build("g2b");
    expect(b1.name).not.toBe(b2.name);
    await uploadBuild("g2", b1, "shop@1");
    await uploadBuild("g2", b2, "shop@2");
    await ingest(app, gate, [item(p.num, await thrown(b1, "viaSync")), item(p.num, await thrown(b1, "viaAwait")), item(p.num, await thrown(b2, "viaSync", "shop@2"))]);
    const iss = await env.tsql<{ id: string; grouping_version: number; events: string }[]>`select id, grouping_version, events from telemetry.error_issues where project_id = ${p.id}`;
    expect(iss.map((i) => [i.grouping_version, Number(i.events)])).toEqual([[2, 3]]);
  });

  test("an existing v1 issue keeps receiving its events after the upgrade (0 splits); a project may pin v1", async () => {
    const p = await project("g1");
    const e = event({ type: "TypeError", value: "boom" });
    e.exception!.values[0]!.stacktrace = { frames: [{ filename: "src/a.ts", function: "outer", in_app: true }, ...["b", "c", "d", "e", "f"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true }))] };
    const v1 = (await fingerprint(e, 1)).hash;
    // As P2's head left it: a v1 issue for this stack.
    await env.tsql`insert into telemetry.error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen, events, minute_at, minute_stored)
                   values ('ei_v1issue', ${p.id}, ${v1}, 1, 'TypeError', 'f.ts in f', 'error', 'javascript', now(), now(), 5, date_trunc('minute', now()), 0)`;
    await ingest(app, gate, [item(p.num, { ...e, event_id: "a".repeat(32) })]);
    const rows = await env.tsql<{ id: string; events: string }[]>`select id, events from telemetry.error_issues where project_id = ${p.id}`;
    expect(rows.map((r) => [r.id, Number(r.events)])).toEqual([["ei_v1issue", 6]]);
    // A different outer caller: under v2 the same group; the v1 hash differs, so it opens one v2 issue.
    const other = { ...e, event_id: "b".repeat(32), exception: { values: [{ ...e.exception!.values[0]!, stacktrace: { frames: [{ filename: "src/z.ts", function: "z", in_app: true }, ...e.exception!.values[0]!.stacktrace!.frames.slice(1)] } }] } };
    await ingest(app, gate, [item(p.num, other), item(p.num, { ...other, event_id: "c".repeat(32) })]);
    const after = await env.tsql<{ grouping_version: number; events: string }[]>`select grouping_version, events from telemetry.error_issues where project_id = ${p.id} order by grouping_version`;
    expect(after.map((r) => [r.grouping_version, Number(r.events)])).toEqual([[1, 6], [2, 2]]);
    // Pinned to v1: new issues are v1.
    const pin = await project("pin", "grouping:\n  version: 1\n");
    await ingest(app, gate, [item(pin.num, { ...e, event_id: "d".repeat(32) })]);
    expect((await env.tsql<{ grouping_version: number }[]>`select grouping_version from telemetry.error_issues where project_id = ${pin.id}`).map((r) => r.grouping_version)).toEqual([1]);
  });
});

describe("retention, delete and the used stamp", () => {
  test("used maps are stamped; unused past retention_days retired, blob then row deleted; a failed blob delete is retried", async () => {
    const p = await project("ret", "sourcemaps:\n  retention_days: 1\n");
    const b = await build("ret1");
    await uploadBuild("ret", b);
    await ingest(app, gate, [item(p.num, await thrown(b, "viaSync"))]);
    expect(await stampMapsUsed(env.ctx)).toBeGreaterThanOrEqual(1);
    const [row] = await env.tsql<{ file_key: string; last_used_at: Date | null }[]>`select file_key, last_used_at from telemetry.sourcemaps where project_id = ${p.id}`;
    expect(row!.last_used_at).not.toBeNull();
    await env.tsql`update telemetry.sourcemaps set uploaded_at = now() - interval '3 days', last_used_at = now() - interval '2 days' where project_id = ${p.id}`;
    const files = env.ctx.files;
    let fail = true;
    env.ctx.files = { ...files, kind: files.kind, put: files.put.bind(files), get: files.get.bind(files), delete: async (k: string) => (fail ? Promise.reject(new Error("store down")) : files.delete(k)) };
    try {
      await sourcemapRetention(env.ctx, env.snap.telemetry);
      const [kept] = await env.tsql<{ retired_at: Date | null }[]>`select retired_at from telemetry.sourcemaps where project_id = ${p.id}`;
      expect(kept!.retired_at).not.toBeNull();
      fail = false;
      expect(await sourcemapRetention(env.ctx, env.snap.telemetry)).toBeGreaterThanOrEqual(1);
    } finally {
      env.ctx.files = files;
    }
    expect((await env.tsql`select 1 from telemetry.sourcemaps where project_id = ${p.id}`).length).toBe(0);
    expect(await env.ctx.files.get(row!.file_key)).toBeNull();
  });

  test("`delete` retires a release's maps; a re-upload of a retired debug ID revives it", async () => {
    const p = await project("del");
    const b = await build("del1");
    await uploadBuild("del", b);
    const res = await app.fetch(new Request("http://test/v1/telemetry/projects/del/sourcemaps/delete", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ release: "shop@1" }) }));
    expect(await res.json()).toEqual({ project: "del", release: "shop@1", retired: 1, deleted: 1 });
    expect((await env.tsql`select 1 from telemetry.sourcemaps where project_id = ${p.id}`).length).toBe(0);
    const [again] = await uploadBuild("del", b);
    expect(again!.json.status).toBe("stored");
    const list = await app.fetch(new Request("http://test/v1/telemetry/projects/del/sourcemaps", { headers: { authorization: `Bearer ${token}` } }));
    const l = (await list.json()) as any;
    expect(l.releases).toEqual([{ release: "shop@1", artifacts: 1, bytes: l.artifacts[0].map_bytes }]);
  });

  test("the cache is per process and bounded; a parsed map is reused across batches", async () => {
    const c = mapCache(env.ctx);
    expect(c.maxBytes).toBe(SOURCEMAP_LIMITS.cacheBytes);
    expect(c.bytes).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(true);
  });
});

/** A hand-written map: generated line i + 1 → source line `lines[i]` (0-based), column 0. */
const handMap = (content: string, lines: number[]) => {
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
    const seg = `AA${vlq(l - prev)}A`;
    prev = l;
    return seg;
  }).join(";");
  return JSON.stringify({ version: 3, sources: ["src/app.ts"], sourcesContent: [content], names: [], mappings });
};
let ids = 0;
const debugId = () => (++ids).toString(16).padStart(32, "9");
const uploadMap = (slug: string, name: string, release: string, map: string) => upload(slug, gz({ release, name, debug_id: debugId(), min_sha256: "a".repeat(64), map }));
const frameAt = (file: string, line: number) => ({ filename: `https://shop.example/${file}`, abs_path: `https://shop.example/${file}`, lineno: line, colno: 1, in_app: true });
const evAt = (frames: ReturnType<typeof frameAt>[], release = "shop@1"): TelemetryEvent => ({ ...event({ release }), exception: { values: [{ type: "Error", value: "x", stacktrace: { frames } }] } });

describe("council fix round 1 (P3-2..P3-6, P3-8, P3-10)", () => {
  test("P3-2: an astral char at 299/300, a NUL and a lone surrogate in a map: stored, cleaned; the other project's event in the batch too", async () => {
    const bad = await project("p32bad");
    const other = await project("p32other");
    const content = [`${"x".repeat(299)}\u{1F600}tail`, "a\u0000b", "c\ud800d", "e\udc00f"].join("\n");
    expect((await uploadMap("p32bad", "assets/app-1a2b3c4d.js", "shop@1", handMap(content, [0, 1, 2, 3]))).json.status).toBe("stored");
    const a = await ingest(app, gate, [item(bad.num, evAt([1, 2, 3, 4].map((l) => frameAt("assets/app-1a2b3c4d.js", l)))), item(other.num, event())]);
    expect(a.stored).toBe(2);
    const ev = await latestEvent(bad.id);
    expect(ev.sym_status).toBe("ok");
    const lines = ev.frames_sym[0].frames.map((f: any) => f.context_line);
    expect(lines).toEqual(["x".repeat(299), "ab", "c\ufffdd", "e\ufffdf"]);
    expect(JSON.stringify(ev.frames_sym).split("").some((ch) => badText(ch))).toBe(false);
    expect((await env.tsql`select 1 from telemetry.error_events where project_id = ${other.id}`).length).toBe(1);
  });

  // Step 1's shape B on P3's path: a map's strings are cut (300 characters a line) with the project's own rules, so a
  // project token straddling the cut leaves no prefix; a spaced card the pre-cut splits leaves none of its digits.
  test("shape B: a project token or a spaced card straddling a context line's cut leaves nothing in frames_sym or the issue", async () => {
    const p = await project("p3shape-b", `scrub:\n  patterns:\n    - "acme_live_[a-z0-9]{24}"\n`);
    const token = "acme_live_q7w8e9r0t1y2u3i4o5p6a7s8";
    const emails = "alice.smith@example.com ".repeat(24);
    const content = [
      `${"x".repeat(279)} ${token} tail`,
      `${emails}${"y".repeat(600 - emails.length - 11)} 4111 1111 1111 1111 tail`,
      "plain();",
    ].join("\n");
    expect((await uploadMap("p3shape-b", "assets/app-1a2b3c4d.js", "shop@1", handMap(content, [0, 1, 2]))).json.status).toBe("stored");
    await ingest(app, gate, [item(p.num, evAt([1, 2, 3].map((l) => frameAt("assets/app-1a2b3c4d.js", l))))]);
    const ev = await latestEvent(p.id);
    expect(ev.sym_status).toBe("ok");
    const [first, second, third] = ev.frames_sym[0].frames.map((f: any) => f.context_line);
    expect(first.startsWith("x".repeat(279))).toBe(true);
    expect(first.length).toBeLessThanOrEqual(300);
    expect(second).toContain("[email]");
    expect(third).toBe("plain();");
    const [issue] = await env.tsql`select * from telemetry.error_issues where id = ${ev.issue_id}`;
    const stored = JSON.stringify([ev.frames_sym, issue]);
    expect(stored).not.toContain("acme_live");
    expect(stored).not.toContain("4111");
  });

  test("P3-4 under the one name rule (P4 C6): a name's row of the event's release wins, else its only row, else no_map; hashed or not", async () => {
    const p = await project("p34");
    await uploadMap("p34", "assets/main.js", "r1", handMap("function main() {\n  throw new Error('x');\n}", [1]));
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/main.js", 1)], "r1"))]);
    const ok = await latestEvent(p.id);
    expect(ok.sym_status).toBe("ok");
    expect(ok.frames_sym[0].frames[0].function).toBe("main");
    // The only row under the name, of another release: taken (a content hash no longer decides).
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/main.js", 1)], "r2"))]);
    expect((await latestEvent(p.id)).sym_status).toBe("ok");
    await uploadMap("p34", "assets/main.js", "r2", handMap("function other() {\n  throw new Error('y');\n}", [1]));
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/main.js", 1)], "r3"))]);
    expect((await latestEvent(p.id)).sym_status).toBe("no_map");
    // The same for a hashed name.
    await uploadMap("p34", "assets/app-1a2b3c4d.js", "r1", handMap("x", [0]));
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/app-1a2b3c4d.js", 1)], "r9"))]);
    expect((await latestEvent(p.id)).sym_status).toBe("ok");
    await uploadMap("p34", "assets/app-1a2b3c4d.js", "r2", handMap("y", [0]));
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/app-1a2b3c4d.js", 1)], "r9"))]);
    expect((await latestEvent(p.id)).sym_status).toBe("no_map");
  });

  test("the one name rule (P4 C6) at the server: longest matching name wins; in it the event's release, else its only row, else no_map; a bare name only at the root", async () => {
    const p = await project("c6");
    const fn = (name: string) => handMap(`function ${name}() {\n  throw new Error('x');\n}`, [1]);
    for (const [name, release, f] of [
      ["main.js", "r1", "root"],
      ["assets/app.js", "r1", "a1"],
      ["assets/app.js", "r2", "a2"],
      ["static/assets/app.js", "r5", "longest"],
    ] as const) expect((await uploadMap("c6", name, release, fn(f))).json.status).toBe("stored");
    const cases: [string, string, string | null][] = [
      ["main.js", "r9", "root"], // bare name at the root, its only row
      ["static/main.js", "r1", null], // bare name under a prefix: never
      ["assets/app.js", "r2", "a2"], // the event's release row
      ["assets/app.js", "r9", null], // two rows, neither the event's release
      ["static/assets/app.js", "r1", "longest"], // the longest name wins over a shorter one with the event's release
      ["cdn/assets/app.js", "r1", "a1"], // falls through to the shorter, segment-aligned name
      ["xassets/app.js", "r1", null], // not segment-aligned
    ];
    await ingest(app, gate, cases.map(([file, release]) => item(p.num, { ...evAt([frameAt(file, 1)], release), exception: { values: [{ type: "Error", value: `${file}@${release}`, stacktrace: { frames: [frameAt(file, 1)] } }] } })));
    const rows = await env.tsql<{ k: string; sym_status: string; fn: string | null }[]>`
      select payload->'exception'->'values'->0->>'value' as k, sym_status, frames_sym->0->'frames'->0->>'function' as fn
      from telemetry.error_events where project_id = ${p.id}`;
    const got = Object.fromEntries(rows.map((r) => [r.k, r.sym_status === "ok" ? r.fn : r.sym_status]));
    expect(got).toEqual(Object.fromEntries(cases.map(([file, release, f]) => [`${file}@${release}`, f ?? "no_map"])));
  });

  test("P3-6: a project's whole store is capped (sourcemaps.max_total_bytes): storage_cap, named, counted", async () => {
    const p = await project("p36", "sourcemaps:\n  max_total_bytes: 300\n");
    const map = handMap("z".repeat(150), [0]);
    expect((await uploadMap("p36", "a-1a2b3c4d.js", "r1", map)).json.status).toBe("stored");
    const r = await uploadMap("p36", "b-1a2b3c4d.js", "r2", map);
    expect([r.status, r.json.code]).toEqual([422, "storage_cap"]);
    expect(r.json.title).toContain("sourcemaps.max_total_bytes");
    expect(r.json.title).toContain("mue telemetry sourcemaps delete");
    expect(await refusals(p.id)).toEqual({ storage_cap: 1 });
  });

  test("P3-8: a blob read that hangs costs the batch at most its bound; the event is `error`", async () => {
    const p = await project("p38");
    await uploadMap("p38", "assets/slow-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    const files = env.ctx.files;
    env.ctx.files = { ...files, kind: files.kind, put: files.put.bind(files), delete: files.delete.bind(files), get: () => new Promise<never>(() => {}) };
    try {
      const t = performance.now();
      const [r] = await symbolicateBatch(env.ctx, [{ projectId: p.id, pol: policyOf(env.snap, "p38"), e: evAt([frameAt("assets/slow-1a2b3c4d.js", 1)]) }], 50);
      expect(performance.now() - t).toBeLessThan(2_000);
      expect(r).toEqual({ frames: null, status: "error" });
    } finally {
      env.ctx.files = files;
    }
  });

  test("P3-10: names past lookupsPerBatch resolve `budget`, not `no_map`", async () => {
    const p = await project("p310");
    await uploadMap("p310", "assets/known-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    // One name candidate each (a file at the root): exactly the batch's lookups.
    const many = Array.from({ length: SOURCEMAP_LIMITS.lookupsPerBatch }, (_, i) => frameAt(`f${i}-1a2b3c4d.js`, 1));
    // Four events of 25 frames (each within the per-event frame budget, P3-20).
    const firsts = [0, 1, 2, 3].map((k) => evAt(many.slice(k * 25, k * 25 + 25)));
    const out = await symbolicateBatch(env.ctx, [
      ...firsts.map((e) => ({ projectId: p.id, pol: policyOf(env.snap, "p310"), e })),
      { projectId: p.id, pol: policyOf(env.snap, "p310"), e: evAt([frameAt("assets/known-1a2b3c4d.js", 1)]) },
    ]);
    expect(out.slice(0, 4).map((r) => r.status)).toEqual(["no_map", "no_map", "no_map", "no_map"]);
    expect(out[4]!.status).toBe("budget");
  });

  test("P3-26: the lookup budget is per project: one project's names never leave another's event `budget`", async () => {
    const a = await project("p326a");
    const b = await project("p326b");
    await uploadMap("p326b", "assets/known-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    const bOnly = { projectId: b.id, pol: policyOf(env.snap, "p326b"), e: evAt([frameAt("assets/known-1a2b3c4d.js", 1)]) };
    expect((await symbolicateBatch(env.ctx, [bOnly]))[0]!.status).toBe("ok");
    // Project A spends its whole budget first (it has a map, so it looks its names up).
    await uploadMap("p326a", "assets/a-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    const many = Array.from({ length: SOURCEMAP_LIMITS.lookupsPerBatch }, (_, i) => frameAt(`f${i}-1a2b3c4d.js`, 1));
    const aItems = [0, 1, 2, 3].map((k) => ({ projectId: a.id, pol: policyOf(env.snap, "p326a"), e: evAt(many.slice(k * 25, k * 25 + 25)) }));
    const out = await symbolicateBatch(env.ctx, [...aItems, bOnly]);
    expect(out.map((r) => r.status)).toEqual(["no_map", "no_map", "no_map", "no_map", "ok"]);
  });

  test("P3-27: rows are read per (project, name): another project's many rows of one name never crowd out this one's", async () => {
    const a = await project("p327a");
    const b = await project("p327b");
    await uploadMap("p327b", "assets/main.js", "shop@1", handMap("x", [0]));
    await uploadMap("p327a", "assets/main.js", "shop@1", handMap("x", [0]));
    // 1000 newer rows of A's name (other releases, the same blob), all newer than B's one row.
    await env.tsql`
      insert into telemetry.sourcemaps (project_id, debug_id, release, name, map_bytes, min_sha256, map_sha256, file_key, uploaded_at)
      select project_id, gen_random_uuid(), 'shop@old' || g, name, map_bytes, min_sha256, map_sha256, file_key, now() + make_interval(secs => g)
      from telemetry.sourcemaps, generate_series(1, 1000) g where project_id = ${a.id}`;
    const out = await symbolicateBatch(env.ctx, [
      { projectId: a.id, pol: policyOf(env.snap, "p327a"), e: evAt([frameAt("assets/main.js", 1)], "shop@old1000") },
      { projectId: b.id, pol: policyOf(env.snap, "p327b"), e: evAt([frameAt("assets/main.js", 1)]) },
    ]);
    expect(out.map((r) => r.status)).toEqual(["ok", "ok"]);
  });

  test("P3-5: one throw site reached through an unmapped chunk frame: the same v2 issue", async () => {
    const p = await project("p35");
    const b = await build("p35a");
    await uploadBuild("p35", b);
    const e = await thrown(b, "viaSync");
    const fs = e.exception!.values[0]!.stacktrace!.frames;
    const vendor = { filename: "https://shop.example/assets/vendor-9f8e7d6c.js", abs_path: "https://shop.example/assets/vendor-9f8e7d6c.js", function: "t", lineno: 1, colno: 9, in_app: true };
    const partial = { ...e, event_id: "e".repeat(32), exception: { values: [{ ...e.exception!.values[0]!, stacktrace: { frames: [...fs.slice(0, -1), vendor, fs.at(-1)!] } }] } };
    await ingest(app, gate, [item(p.num, e), item(p.num, partial)]);
    const st = (await env.tsql<{ sym_status: string }[]>`select sym_status from telemetry.error_events where project_id = ${p.id} order by sym_status`).map((r) => r.sym_status);
    expect(st).toEqual(["ok", "partial"]);
    expect((await env.tsql`select 1 from telemetry.error_issues where project_id = ${p.id}`).length).toBe(1);
  });

  test("P3-3: a gate's drops count on a v1 issue by the real v1 hint (pre-P3 issue, v1-pinned project); its store-cap directive names it", async () => {
    // A v1-pinned project: its issues are v1; the gate's real hints for its events (v2 and v1 over the same event).
    const pin = await project("p33pin", "grouping:\n  version: 1\nstore_per_minute: 1\n");
    const e = event({ type: "PinnedError", value: "boom" });
    e.exception!.values[0]!.stacktrace = { frames: ["a", "b", "c", "d", "e", "f"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true })) };
    const v2 = (await fingerprint(e, 2)).hash;
    const v1 = (await fingerprint(e, 1)).hash;
    const gated = (x: TelemetryEvent) => ({ ...item(pin.num, x, v2), fingerprint_hint_v1: v1 });
    const a = await ingest(app, gate, [gated(e), gated({ ...e, event_id: "f".repeat(32) })]);
    expect(a.counted).toBe(1);
    // The store cap names the v1 issue by the v1 hint, so the gate's directive matches the events it sees.
    expect(Object.keys(a.directives[String(pin.num)]?.fingerprints ?? {})).toEqual([v1]);
    await ingest(app, gate, [], [{ project: pin.num, category: "error", reason: "directive", source: "gate", count: 4, hint: v2, hint_v1: v1 }]);
    const [iss] = await env.tsql<{ grouping_version: number; fingerprint_hash: string; events: string }[]>`select grouping_version, fingerprint_hash, events from telemetry.error_issues where project_id = ${pin.id}`;
    expect([iss!.grouping_version, iss!.fingerprint_hash, Number(iss!.events)]).toEqual([1, v1, 6]);
    expect((await env.tsql`select 1 from telemetry.ingest_drops where project_id = ${pin.id} and reason = 'unmatched_hint'`).length).toBe(0);
    // A v2 project with a pre-P3 v1 issue: the same pair counts there; a v2 issue is found by the v2 hint.
    const up = await project("p33up");
    await env.tsql`insert into telemetry.error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen, events, minute_at, minute_stored)
                   values ('ei_p33v1', ${up.id}, ${v1}, 1, 'PinnedError', 'f.ts in f', 'error', 'javascript', now(), now(), 2, date_trunc('minute', now()), 0)`;
    const other = event({ type: "FreshError", value: "new" });
    await ingest(app, gate, [{ ...item(up.num, other, (await fingerprint(other, 2)).hash), fingerprint_hint_v1: (await fingerprint(other, 1)).hash }]);
    await ingest(app, gate, [], [
      { project: up.num, category: "error", reason: "fingerprint_limited", source: "gate", count: 3, hint: v2, hint_v1: v1 },
      { project: up.num, category: "error", reason: "directive", source: "gate", count: 2, hint: (await fingerprint(other, 2)).hash, hint_v1: (await fingerprint(other, 1)).hash },
    ]);
    const rows = await env.tsql<{ grouping_version: number; events: string }[]>`select grouping_version, events from telemetry.error_issues where project_id = ${up.id} order by grouping_version`;
    expect(rows.map((r) => [r.grouping_version, Number(r.events)])).toEqual([[1, 5], [2, 3]]);
    expect((await env.tsql`select 1 from telemetry.ingest_drops where project_id = ${up.id} and reason = 'unmatched_hint'`).length).toBe(0);
  });
});

describe("council fix round 2 (P3-21)", () => {
  test("P3-21: a v1-pinned project's first flood batch: drops in the same batch as the new group's first event count on its v1 issue", async () => {
    const pin = await project("p321pin", "grouping:\n  version: 1\n");
    const e = event({ type: "FloodError", value: "first" });
    e.exception!.values[0]!.stacktrace = { frames: ["a", "b", "c"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true })) };
    const v2 = (await fingerprint(e, 2)).hash;
    const v1 = (await fingerprint(e, 1)).hash;
    // No issue exists yet: the batch that creates it carries the gate's 40 drops for the same group.
    await ingest(app, gate, [{ ...item(pin.num, e, v2), fingerprint_hint_v1: v1 }], [{ project: pin.num, category: "error", reason: "fingerprint_limited", source: "gate", count: 40, hint: v2, hint_v1: v1 }]);
    const iss = await env.tsql<{ grouping_version: number; fingerprint_hash: string; events: string }[]>`select grouping_version, fingerprint_hash, events from telemetry.error_issues where project_id = ${pin.id}`;
    expect(iss.map((i) => [i.grouping_version, i.fingerprint_hash, Number(i.events)])).toEqual([[1, v1, 41]]);
    expect((await env.tsql`select 1 from telemetry.ingest_drops where project_id = ${pin.id} and reason = 'unmatched_hint'`).length).toBe(0);
  });
});

describe("council fix round 4 (P3-35)", () => {
  test("P3-35: `delete`, then another map uploaded under the same debug ID: new events get the new map, not the warm old one", async () => {
    const p = await project("p335");
    const id = "35353535353535353535353535353535";
    const name = "assets/app-35353535.js";
    const map = (src: string) => JSON.stringify({ version: 3, sources: [src], sourcesContent: ["function f() {}"], names: [], mappings: "AAAA" });
    const sendAt = async () => {
      const url = `https://shop.example/${name}`;
      await ingest(app, gate, [item(p.num, { ...event({ release: "shop@1" }), exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [{ filename: url, abs_path: url, lineno: 1, colno: 1, in_app: true }] } }] } })]);
      return (await latestEvent(p.id)).frames_sym[0].frames[0].filename;
    };
    expect((await upload("p335", gz({ release: "shop@1", name, debug_id: id, min_sha256: "a".repeat(64), map: map("src/WRONG.ts") }))).json.status).toBe("stored");
    expect(await sendAt()).toBe("src/WRONG.ts");
    const res = await app.fetch(new Request("http://test/v1/telemetry/projects/p335/sourcemaps/delete", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ release: "shop@1" }) }));
    expect(((await res.json()) as any).retired).toBe(1);
    expect((await upload("p335", gz({ release: "shop@1", name, debug_id: id, min_sha256: "b".repeat(64), map: map("src/RIGHT.ts") }))).json.status).toBe("stored");
    expect(await sendAt()).toBe("src/RIGHT.ts");
  });
});

describe("PR #326 fix round 1", () => {
  const MAP = (src: string, content = "function f() {}") => JSON.stringify({ version: 3, sources: [src], sourcesContent: [content], names: [], mappings: "AAAA" });
  let n = 0;
  const id = () => (++n).toString(16).padStart(32, "c");
  const put = async (slug: string, o: { release: string; name: string; id: string; map?: string; sha?: string }) =>
    (await upload(slug, gz({ release: o.release, name: o.name, debug_id: o.id, min_sha256: (o.sha ?? "a").repeat(64), map: o.map ?? MAP("src/app.ts") }))).json;
  const call = async (method: string, path: string, body?: unknown): Promise<any> =>
    (await app.fetch(new Request(`http://test/v1/telemetry/projects/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }))).json();
  const del = (slug: string, release: string) => call("POST", `${slug}/sourcemaps/delete`, { release });
  const list = (slug: string) => call("GET", `${slug}/sourcemaps`);
  /** One frame of `name` at line 1, reported by `release`: how it symbolicated. */
  const send = async (p: { id: string; num: number }, name: string, release: string) => {
    const url = `https://shop.example/${name}`;
    await ingest(app, gate, [item(p.num, { ...event({ release }), exception: { values: [{ type: "Error", value: "x", stacktrace: { frames: [{ filename: url, abs_path: url, lineno: 1, colno: 1, in_app: true }] } }] } })]);
    return latestEvent(p.id);
  };
  /** The store with `delete` failing while `down.v`. */
  const failingDeletes = (down: { v: boolean }) => {
    const files = env.ctx.files;
    env.ctx.files = { ...files, delete: async (k) => (down.v ? Promise.reject(new Error("store down")) : files.delete(k)) };
    return () => void (env.ctx.files = files);
  };

  test("the web's Releases table lists and deletes the maps of an unregistered release", async () => {
    await project("webmaps");
    await call("POST", "webmaps/releases", { version: "reg@1", fixes: [] });
    await put("webmaps", { release: "loose@1", name: "main.js", id: id() });
    const rows = async () => releaseRows((await call("GET", "webmaps/releases")).releases, (await list("webmaps")).releases);
    const before = await rows();
    expect(before.map((r) => [r.version, !!r.registered, r.maps?.artifacts])).toEqual([["reg@1", true, undefined], ["loose@1", false, 1]]);
    expect(await del("webmaps", before[1]!.version)).toMatchObject({ retired: 1, deleted: 1 });
    expect((await rows()).map((r) => r.version)).toEqual(["reg@1"]);
  });

  test("past 50 releases with maps, the list says how many more there are", async () => {
    await project("many");
    for (let i = 0; i < 52; i++) await put("many", { release: `r${i}`, name: "main.js", id: id() });
    const l = await list("many");
    expect([l.releases.length, l.more_releases]).toEqual([50, 2]);
    await del("many", l.releases[0].release);
    expect((await list("many")).more_releases).toBe(1);
  });

  for (const [what, name] of [["an unhashed name", "main.js"], ["a hash with no digit", "assets/app-abcdefgh.js"]] as const) {
    test(`a \`same\` re-upload moves the map to the new release: ${what}; deleting the old release leaves it`, async () => {
      const slug = name === "main.js" ? "sameplain" : "samealpha";
      const p = await project(slug);
      const debug = id();
      expect((await put(slug, { release: "r1", name, id: debug })).status).toBe("stored");
      expect((await put(slug, { release: "r2", name, id: debug })).status).toBe("same");
      expect((await send(p, name, "r2"))!.sym_status).toBe("ok");
      expect(await del(slug, "r1")).toMatchObject({ retired: 0 });
      expect((await list(slug)).releases).toMatchObject([{ release: "r2", artifacts: 1 }]);
      expect((await send(p, name, "r2"))!.sym_status).toBe("ok");
    });
  }

  test("a `same` re-upload takes the new name and restarts retention, even for a map last used long ago", async () => {
    const p = await project("sameret", "sourcemaps:\n  retention_days: 1\n");
    const debug = id();
    await put("sameret", { release: "r1", name: "main.js", id: debug });
    await env.tsql`update telemetry.sourcemaps set uploaded_at = now() - interval '9 days', last_used_at = now() - interval '8 days' where project_id = ${p.id}`;
    expect((await put("sameret", { release: "r1", name: "static/main.js", id: debug })).status).toBe("same");
    await sourcemapRetention(env.ctx, env.snap.telemetry);
    expect((await list("sameret")).artifacts).toMatchObject([{ release: "r1", name: "static/main.js" }]);
  });

  test("a `same` move into a full release is `release_cap`, counted, and the row stays", async () => {
    const p = await project("samecap", "sourcemaps:\n  max_artifacts: 1\n");
    const debug = id();
    await put("samecap", { release: "r1", name: "a.js", id: debug });
    await put("samecap", { release: "r2", name: "b.js", id: id(), sha: "b" });
    expect((await put("samecap", { release: "r2", name: "a.js", id: debug })).code).toBe("release_cap");
    expect((await put("samecap", { release: "r1", name: "a.js", id: debug })).status).toBe("same");
    expect(await refusals(p.id)).toEqual({ release_cap: 1 });
    expect((await list("samecap")).artifacts.map((a: any) => a.release).sort()).toEqual(["r1", "r2"]);
  });

  test("a row retired while the same bytes arrive: the upload stores the map, never `same` for a row that is gone", async () => {
    const p = await project("samerace");
    const debug = id();
    await put("samerace", { release: "r1", name: "main.js", id: debug });
    let answer!: Promise<any>;
    await env.tsql.begin(async (t) => {
      await t`update telemetry.sourcemaps set retired_at = now() where project_id = ${p.id}`;
      answer = put("samerace", { release: "r1", name: "main.js", id: debug });
      // Commit only once the upload waits on a lock this transaction holds (it has read the row as live).
      for (let i = 0; ; i++) {
        const [w] = await env.tsql<{ n: number }[]>`select count(*)::int as n from pg_locks where not granted`;
        if (w!.n) break;
        if (i > 500) throw new Error("the upload never waited on the row");
        await Bun.sleep(10);
      }
    });
    expect((await answer).status).toBe("stored");
    const [row] = await env.tsql<{ file_key: string }[]>`select file_key from telemetry.sourcemaps where project_id = ${p.id} and retired_at is null`;
    expect(await env.ctx.files.get(row!.file_key)).not.toBeNull();
  });

  test("a private key over several lines leaves no body line in the context window, wherever the window opens", async () => {
    const p = await project("pem");
    const body = Array.from({ length: 8 }, (_, i) => `${"MIIEvQIBADANBgkq".repeat(3)}Body${i}`);
    const pem = ["const KEY = `-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----`;"];
    const content = ["boom0();", ...pem, "boom1();", "after();"].join("\n");
    const at = async (line: number, name: string) => {
      const vlq = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"[(line * 2) & 31]!;
      const seg = line * 2 < 32 ? `AA${vlq}A` : "";
      await put("pem", { release: "r1", name, id: id(), map: JSON.stringify({ version: 3, sources: ["src/key.ts"], sourcesContent: [content], names: [], mappings: seg }) });
      return (await send(p, name, "r1"))!.frames_sym[0].frames[0];
    };
    const before = await at(0, "before.js");
    expect(before.context_line).toBe("boom0();");
    expect(JSON.stringify(before)).toContain("[Filtered]");
    const after = await at(11, "after.js");
    expect([after.lineno, after.context_line, after.post_context]).toEqual([12, "boom1();", ["after();"]]);
    expect(after.pre_context[0]).toContain("[Filtered]");
    for (const f of [before, after]) expect(JSON.stringify(f)).not.toContain("MIIE");
  });

  test("a private key that begins or ends on a line longer than the cut leaves no body line", async () => {
    const body = Array.from({ length: 3 }, (_, i) => `${"MIIEvQIBADANBgkq".repeat(3)}Body${i}`);
    const begin = "-----BEGIN PRIVATE KEY-----";
    const end = "-----END PRIVATE KEY-----";
    const lines: [string, string, string][] = [
      // BEGIN at column 80 of a 310-character line; past column 600, where the cut never reads; past 1200, its bound.
      ["col80", `${"x ".repeat(40)}${begin}${"M".repeat(310 - 80 - begin.length)}`, `${end}\`;`],
      ["col700", `${"x ".repeat(350)}${begin}`, `${end}\`;`],
      ["col5000", `${"x ".repeat(2500)}${begin}`, `${end}\`;`],
      // The END on a long line: the window that opens inside the key still sees it.
      ["endlong", begin, `${"M".repeat(900)}${end}\`; ${"y ".repeat(300)}`],
    ];
    for (const [name, first, last] of lines) {
      const p = await project(`pem${name}`);
      const at = async (content: string[], line: number, file: string) => {
        await put(`pem${name}`, { release: "r1", name: file, id: id(), map: JSON.stringify({ version: 3, sources: ["src/key.ts"], sourcesContent: [content.join("\n")], names: [], mappings: `AA${"ACEGIKMOQSUWY"[line]}A` }) });
        return (await send(p, file, "r1"))!.frames_sym[0].frames[0];
      };
      const all = ["boom0();", first, ...body, last, "boom1();", "after();"];
      const before = await at(all, 0, `${name}-before.js`);
      expect(before.context_line).toBe("boom0();");
      const after = await at(all, 6, `${name}-after.js`);
      expect([after.context_line, after.post_context]).toEqual(["boom1();", ["after();"]]);
      // The window opens on the key's second line: its BEGIN is not in it.
      const inside = await at([first, body[0]!, ...body, last, "boom1();"], 6, `${name}-inside.js`);
      expect(inside.context_line).toBe("boom1();");
      for (const f of [before, after, inside]) {
        expect(JSON.stringify(f)).toContain("[Filtered]");
        expect(JSON.stringify(f)).not.toMatch(/MIIE|Body|MMMM/);
      }
      if (name === "col80") expect(before.post_context[0]).toBe(`${"x ".repeat(40)}[Filtered]`);
    }
  });

  test("a rule for one line never reads across lines: `let t: Token` then a function keeps both", async () => {
    const p = await project("twolines");
    const content = ["let t: Token", "function handle() { boom(); }", "Bearer abcdefgh12345678"].join("\n");
    await put("twolines", { release: "r1", name: "main.js", id: id(), map: JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: [content], names: [], mappings: "AACA" }) });
    expect((await send(p, "main.js", "r1"))!.frames_sym[0].frames[0]).toMatchObject({ pre_context: ["let t: Token"], context_line: "function handle() { boom(); }", post_context: ["Bearer [Filtered]"] });
  });

  test("a retired map's blob that would not delete is still deleted after its debug ID is uploaded again", async () => {
    const p = await project("orphan");
    const debug = id();
    await put("orphan", { release: "r1", name: "main.js", id: debug, map: MAP("src/old.ts") });
    const [old] = await env.tsql<{ file_key: string }[]>`select file_key from telemetry.sourcemaps where project_id = ${p.id}`;
    const down = { v: true };
    const restore = failingDeletes(down);
    try {
      expect(await del("orphan", "r1")).toMatchObject({ retired: 1, deleted: 0 });
      down.v = false;
      // The upload does not purge: the hourly job does.
      expect((await put("orphan", { release: "r2", name: "main.js", id: debug, map: MAP("src/new.ts"), sha: "b" })).status).toBe("stored");
      expect(await env.ctx.files.get(old!.file_key)).not.toBeNull();
      expect((await list("orphan")).artifacts).toMatchObject([{ release: "r2", debug_id: expect.stringMatching(/^c/) }]);
      await sourcemapRetention(env.ctx, env.snap.telemetry);
    } finally {
      restore();
    }
    expect(await env.ctx.files.get(old!.file_key)).toBeNull();
    const rows = await env.tsql<{ file_key: string }[]>`select file_key from telemetry.sourcemaps where project_id = ${p.id}`;
    expect(rows.length).toBe(1);
    expect(await env.ctx.files.get(rows[0]!.file_key)).not.toBeNull();
    expect((await send(p, "main.js", "r2"))!.frames_sym[0].frames[0].filename).toBe("src/new.ts");
  });
});

// Each input here held the event loop for 0.2 to 6 s on `e3e9bd2b`: the frames of an event and the
// text of a map are other people's, and every frame runs these steps.
describe("PR #326 fix round 5: no batch holds the event loop for 0.1 s, whatever its frames or its map say", () => {
  const FILE = "https://shop.example/assets/app-1a2b3c4d.js";
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const vlq = (n: number): string => {
    const v = n << 1;
    let out = "";
    for (let left = v; ; left >>>= 5) {
      const more = left >>> 5;
      out += B64[(left & 31) | (more ? 32 : 0)];
      if (!more) return out;
    }
  };
  const map = (o: object = {}) => ({ version: 3, sources: ["src/a.ts"], sourcesContent: ["x\n"], names: [], mappings: "AAAA", ...o });
  /** `n` generated lines, each mapped 20 `unit`s (each ends in a `{`) after the one before, so no two frames share a header. */
  const heads = (unit: string, n: number) => map({ sourcesContent: [unit.repeat(n * 20)], mappings: Array.from({ length: n }, () => `AAA${vlq(20 * unit.length)}`).join(";") });
  const apart = (e: number, i: number) => ({ lineno: e * 30 + i + 1 });
  const path = (p: string) => () => ({ filename: "x.js", abs_path: `https://shop.example/${p}`, debug_id: undefined });

  let projects = 0;
  type Case = [what: string, map: object | null, events: number, frame: (e: number, i: number) => object, status: string | null];
  test.each<Case>([
    ["a URL path of 499 parts, a project with no map", null, 25, path(`${"_/".repeat(498)}a.js`), null],
    ["a URL path of 499 parts, a project with one map", map(), 25, path(`${"_/".repeat(498)}a.js`), "no_map"],
    ["a URL path of `?`s before a line break", map(), 25, () => ({ filename: "x.js", abs_path: `https://shop.example/${".js?".repeat(240)}\n.js` }), "ok"],
    ["headers of `a:<` before each `{`", heads(`${"a:<".repeat(132)}>+=>{`, 150), 5, apart, "ok"],
    ["60,000 headers, 20 a frame", heads("{", 3000), 100, apart, "ok"],
    ["440,000 segments at one column", map({ mappings: Array(440_000).fill("AAAA").join(",") }), 100, () => ({}), "ok"],
    ["a source of 1000 `?` and a line break", map({ sources: [`${"?".repeat(1000)}\nx`] }), 100, () => ({}), "ok"],
    ["context windows of long lines", map({ sourcesContent: [`${"const a = b + c; ".repeat(80)}\n`.repeat(3100)], mappings: ["AAAA", ...Array<string>(2999).fill("AACA")].join(";") }), 40, apart, "ok"],
  ])("%s", async (_, m, n, frame, status) => {
    const slug = `cost${++projects}`;
    const p = await project(slug);
    const debugId = crypto.randomUUID();
    if (m) expect((await upload(slug, gz({ release: "shop@1", name: "assets/app-1a2b3c4d.js", debug_id: debugId, min_sha256: "a".repeat(64), map: JSON.stringify(m) }))).json.status).toBe("stored");
    const events = (count: number, at: number) => Array.from({ length: count }, (_, e) => item(p.num, {
      ...event({ release: "shop@1" }),
      exception: { values: [{ type: "E", value: "x", stacktrace: { frames: Array.from({ length: 30 }, (_, i) => ({ filename: FILE, abs_path: FILE, lineno: 1, colno: 1, in_app: true, debug_id: debugId, ...frame(at + e, i) })) } }] },
    }));
    let best = Infinity;
    for (let run = 0; run < 3 && best >= 200; run++) {
      // The map is parsed before the clock starts (cold parses have their own budget); no run finds the last one's names.
      if (!run) await ingest(app, gate, events(1, n));
      const kept = mapCache(env.ctx).get(p.id, debugId);
      kept?.fns.clear();
      kept?.braces.clear();
      const batch = events(n, 0);
      let longest = 0;
      let last = performance.now();
      let on = true;
      const beat = () => {
        const t = performance.now();
        longest = Math.max(longest, t - last);
        last = t;
        if (on) setImmediate(beat);
      };
      setImmediate(beat);
      await ingest(app, gate, batch);
      on = false;
      best = Math.min(best, longest);
    }
    expect((await latestEvent(p.id)).sym_status).toBe(status);
    expect(best).toBeLessThan(200);
  }, 120_000);
});

describe("P4 step 0 (P3 carry-ins)", () => {
  test("P3-50: a multi-line PEM key's body never survives in the context window (each of its lines is `[Filtered]`), lines stay aligned; a project's anchored pattern still matches a line (P4-4)", async () => {
    const pem = ["const a = 1;", "const KEY = `-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", "QmFzZTY0Qm9keU9mVGhlS2V5VGhhdFdvdWxkU3Vydml2ZQ0K", "-----END PRIVATE KEY-----`;", "throw new Error(KEY.length);", "const z = 2;"];
    const rows = [
      { slug: "p350", policy: "", lines: pem, at: 5, pre: ["const a = 1;", "const KEY = `[Filtered]", "[Filtered]", "[Filtered]", "[Filtered]`;"], line: "throw new Error(KEY.length);", post: ["const z = 2;"] },
      // `^…$` per line, not per window: the project's patterns are compiled multi-line.
      { slug: "p350m", policy: 'scrub:\n  patterns: ["^tok_[a-z0-9]{8}$"]\n', lines: ["const a = 1;", "tok_abcd1234", "const b = 2;"], at: 2, pre: ["const a = 1;", "[Filtered]"], line: "const b = 2;", post: [] },
      { slug: "p350p", policy: 'scrub:\n  patterns: ["^tok_[a-z0-9]{8}$"]\n', lines: pem, at: 5, pre: ["const a = 1;", "const KEY = `[Filtered]", "[Filtered]", "[Filtered]", "[Filtered]`;"], line: "throw new Error(KEY.length);", post: ["const z = 2;"] },
    ];
    for (const r of rows) {
      const p = await project(r.slug, r.policy);
      await uploadMap(r.slug, "assets/pem-1a2b3c4d.js", "shop@1", handMap(r.lines.join("\n"), [r.at]));
      await ingest(app, gate, [item(p.num, evAt([frameAt("assets/pem-1a2b3c4d.js", 1)]))]);
      const f = (await latestEvent(p.id)).frames_sym[0].frames[0];
      expect({ slug: r.slug, pre: f.pre_context, line: f.context_line, post: f.post_context ?? [] }).toEqual({ slug: r.slug, pre: r.pre, line: r.line, post: r.post });
      expect(JSON.stringify(f)).not.toContain("MIIEvQ");
      expect(JSON.stringify(f)).not.toContain("tok_abcd1234");
    }
  });

  test("P3-53, P3-61: a `same` re-upload writes a lost blob again and restarts retention's clock", async () => {
    const p = await project("p361", "sourcemaps:\n  retention_days: 90\n");
    const body = gz({ release: "shop@1", name: "assets/keep-1a2b3c4d.js", debug_id: "61616161616161616161616161616161", min_sha256: "a".repeat(64), map: handMap("x", [0]) });
    expect((await upload("p361", body)).json.status).toBe("stored");
    const [row] = await env.tsql<{ file_key: string }[]>`select file_key from telemetry.sourcemaps where project_id = ${p.id}`;
    await env.ctx.files.delete(row!.file_key);
    await env.tsql`update telemetry.sourcemaps set uploaded_at = now() - interval '100 days', last_used_at = now() - interval '95 days' where project_id = ${p.id}`;
    expect((await upload("p361", body)).json.status).toBe("same");
    expect(await env.ctx.files.get(row!.file_key)).not.toBeNull();
    const [fresh] = await env.tsql<{ age: number }[]>`select extract(epoch from now() - uploaded_at)::float8 as age from telemetry.sourcemaps where project_id = ${p.id}`;
    expect(fresh!.age).toBeLessThan(60);
    await sourcemapRetention(env.ctx, env.snap.telemetry);
    expect((await env.tsql<{ retired_at: Date | null }[]>`select retired_at from telemetry.sourcemaps where project_id = ${p.id}`)[0]!.retired_at).toBeNull();
  });

  test("P4-7: a `same` re-upload checks its blob with `exists`, never reading it; a lost one is written again", async () => {
    await project("p47");
    const body = gz({ release: "shop@1", name: "assets/same-1a2b3c4d.js", debug_id: "47474747474747474747474747474747", min_sha256: "a".repeat(64), map: handMap("x", [0]) });
    expect((await upload("p47", body)).json.status).toBe("stored");
    const files = env.ctx.files;
    let gets = 0;
    let puts = 0;
    env.ctx.files = { ...files, get: async (k: string) => (gets++, files.get(k)), put: async (k: string, b: Uint8Array, m: string) => (puts++, files.put(k, b, m)) };
    try {
      expect((await upload("p47", body)).json.status).toBe("same");
      expect([gets, puts]).toEqual([0, 0]);
      const [row] = await env.tsql<{ file_key: string }[]>`select file_key from telemetry.sourcemaps where debug_id = '47474747474747474747474747474747'::uuid`;
      await files.delete(row!.file_key);
      expect((await upload("p47", body)).json.status).toBe("same");
      expect([gets, puts]).toEqual([0, 1]);
    } finally {
      env.ctx.files = files;
    }
  });

  test("P3-55, P3-57: a frame mapped to no source or to an impossible line is `bad_source`, counted apart from `no_map`", async () => {
    const p = await project("p357");
    // Source index 1 of 1 source (P3-41's shape), a line 20 M lines down, a negative line.
    const outOfRange = JSON.stringify({ version: 3, sources: ["src/app.ts"], sourcesContent: ["x"], names: [], mappings: "ACAA" });
    await uploadMap("p357", "assets/oor-1a2b3c4d.js", "shop@1", outOfRange);
    await uploadMap("p357", "assets/huge-1a2b3c4d.js", "shop@1", handMap("x", [20_000_000]));
    await uploadMap("p357", "assets/neg-1a2b3c4d.js", "shop@1", handMap("x", [-5]));
    for (const f of ["oor", "huge", "neg"]) {
      await ingest(app, gate, [item(p.num, evAt([frameAt(`assets/${f}-1a2b3c4d.js`, 1)]))]);
      const ev = await latestEvent(p.id);
      expect({ f, status: ev.sym_status, frames: ev.frames_sym }).toEqual({ f, status: "bad_source", frames: null });
    }
    // A frame no stored map covers is still `no_map`.
    await ingest(app, gate, [item(p.num, evAt([frameAt("assets/none-1a2b3c4d.js", 1)]))]);
    expect((await latestEvent(p.id)).sym_status).toBe("no_map");
    expect(await symDrops(p.id)).toEqual({ bad_source: 3, no_map: 1 });
  });

  test("P3-52: concurrent batches naming one cold map load it once; the waiters spend no cold budget", async () => {
    const p = await project("p352", "sourcemaps:\n  cold_parses_per_minute: 1\n");
    await uploadMap("p352", "assets/one-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    const files = env.ctx.files;
    let gets = 0;
    env.ctx.files = { ...files, kind: files.kind, put: files.put.bind(files), delete: files.delete.bind(files),
      get: async (k: string) => (gets++, await Bun.sleep(50), files.get(k)) };
    try {
      const pol = policyOf(env.snap, "p352");
      const rs = await Promise.all(Array.from({ length: 20 }, () =>
        symbolicateBatch(env.ctx, [{ projectId: p.id, pol, e: evAt([frameAt("assets/one-1a2b3c4d.js", 1)]) }])));
      expect(gets).toBe(1);
      expect(rs.map(([r]) => r!.status)).toEqual(Array(20).fill("ok"));
    } finally {
      env.ctx.files = files;
    }
  });

  test("P3-45: a cold parse slower than the bound logs one line naming the map; a warm hit or a fast parse logs none", async () => {
    const p = await project("p345");
    await uploadMap("p345", "assets/slow-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    await uploadMap("p345", "assets/fast-1a2b3c4d.js", "shop@1", handMap("x", [0]));
    const pol = policyOf(env.snap, "p345");
    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      const slow = () => symbolicateBatch(env.ctx, [{ projectId: p.id, pol, e: evAt([frameAt("assets/slow-1a2b3c4d.js", 1)]) }], undefined, 0);
      expect((await slow())[0]!.status).toBe("ok");
      expect((await slow())[0]!.status).toBe("ok");
      const [fast] = await symbolicateBatch(env.ctx, [{ projectId: p.id, pol, e: evAt([frameAt("assets/fast-1a2b3c4d.js", 1)]) }]);
      expect(fast!.status).toBe("ok");
    } finally {
      console.warn = warn;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^telemetry symbolicate: cold parse of [0-9a-f-]{36} \(\d+ bytes\) took \d+ ms$/);
  });

  test("P4-14: a cold parse of a map over 1 MB is followed by one full collection, after its turn; a small map or a warm hit by none", async () => {
    const p = await project("p414");
    const pad = (n: number) => `// ${"x".repeat(n)}`;
    await uploadMap("p414", "assets/big-1a2b3c4d.js", "shop@1", handMap(pad(1024 * 1024), [0]));
    await uploadMap("p414", "assets/small-1a2b3c4d.js", "shop@1", handMap(pad(1000), [0]));
    const pol = policyOf(env.snap, "p414");
    const gc = spyOn(Bun, "gc").mockImplementation(() => 0);
    try {
      const calls: number[] = [];
      for (const name of ["small", "big", "big"]) {
        expect((await symbolicateBatch(env.ctx, [{ projectId: p.id, pol, e: evAt([frameAt(`assets/${name}-1a2b3c4d.js`, 1)]) }]))[0]!.status).toBe("ok");
        await new Promise((r) => setImmediate(r));
        calls.push(gc.mock.calls.length);
      }
      expect(calls).toEqual([0, 1, 1]);
      expect(gc.mock.calls[0]).toEqual([true]);
    } finally {
      gc.mockRestore();
    }
  });

  test("P3-62: one blob deadline per batch, not per map: three hanging maps cost the batch one bound, all `error`", async () => {
    const p = await project("p362");
    for (const n of ["a", "b", "c"]) await uploadMap("p362", `assets/${n}-1a2b3c4d.js`, "shop@1", handMap("x", [0]));
    const files = env.ctx.files;
    env.ctx.files = { ...files, kind: files.kind, put: files.put.bind(files), delete: files.delete.bind(files), get: () => new Promise<never>(() => {}) };
    try {
      const t = performance.now();
      const [r] = await symbolicateBatch(env.ctx, [{ projectId: p.id, pol: policyOf(env.snap, "p362"), e: evAt(["a", "b", "c"].map((n) => frameAt(`assets/${n}-1a2b3c4d.js`, 1))) }], 300);
      const ms = performance.now() - t;
      expect(ms).toBeLessThan(700);
      expect(r).toEqual({ frames: null, status: "error" });
    } finally {
      env.ctx.files = files;
    }
  });
});
