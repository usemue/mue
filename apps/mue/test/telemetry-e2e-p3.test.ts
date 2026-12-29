// P3's normal-use scenarios 22–27 (ADR 0018 "P3") and P4's 29 (the one name
// rule: an app served under a prefix), end to end: real builds
// (Vite 8 with `sourcemapDebugIds`, Bun 1.3), `mue telemetry sourcemaps upload`'s walker, an SDK through the gate (in
// process, routed to the app), Mue's ingest, the emitter's thread and `errors show`. Scenario 24's `debug_meta` path runs
// the official @sentry/bun in a child process with `_sentryDebugIds` set, against the gate served on a port.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../src/domain/access.ts";
import { uploadBody, walkBuild } from "../src/cli/sourcemaps.ts";
import { createGate, type Gate } from "../src/gate/gate.ts";
import { init } from "../src/sdk/telemetry.ts";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { emitTransitions } from "../src/server/telemetry-issues.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, type App } from "./support/telemetry.ts";
import { gateClock, issuesChannelFiles } from "./telemetry-mock.ts";

const UPSTREAM = "http://test";
const GATE = "https://gate.test";
const APP_DIR = join(import.meta.dir, "..");

let env: TestEnv;
let app: App;
let ada: Actor;
let dir: string;
let gateCreds: { id: string; secret: string };
const tokens: Record<"admin" | "bob" | "zed", string> = { admin: "", bob: "", zed: "" };

async function api(who: keyof typeof tokens, method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; headers: Record<string, string> }): Promise<{ status: number; json: any }> {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method, headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}`, ...(raw?.headers ?? {}) },
    ...(raw ? { body: raw.bytes as Uint8Array<ArrayBuffer> } : body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: await res.json() };
}
async function ok(who: keyof typeof tokens, method: string, path: string, body?: unknown): Promise<any> {
  const r = await api(who, method, path, body);
  if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
}

function stack(): { gate: Gate; transport: (u: string, i: RequestInit) => Promise<Response> } {
  const clock = gateClock();
  const gate = createGate({ MUE_GATE_UPSTREAM: UPSTREAM, MUE_GATE_ID: gateCreds.id, MUE_GATE_SECRET: gateCreds.secret }, { now: clock.now, fetch: async (req) => app.fetch(req) });
  return { gate, transport: (u, i) => gate.fetch(new Request(u, i)) };
}

async function project(slug: string, policy = ""): Promise<{ num: number; key: string; dsn: string; id: string }> {
  const r = await ok("admin", "POST", "/v1/telemetry/projects", { slug, channel: "eng/bugs", gate_url: GATE });
  if (policy) await apply(env, ada, { [`telemetry/${slug}.yaml`]: `issues_channel: eng/bugs\n${policy}` });
  return { num: r.project.num, key: r.key.public_key, dsn: r.dsn, id: r.project.id };
}

/** Every artifact of a build directory through the upload route, as `mue telemetry sourcemaps upload` sends them. */
async function uploadDir(who: keyof typeof tokens, slug: string, release: string, buildDir: string) {
  const { artifacts } = await walkBuild(buildDir);
  const out = [];
  for (const a of artifacts) out.push(await api(who, "POST", `/v1/telemetry/projects/${slug}/sourcemaps`, undefined, { bytes: uploadBody(slug, release, a), headers: { "content-encoding": "gzip" } }));
  return out;
}

/** The app's code: a throw under five shared frames (each checks its result, so no frame is a tail call or inlined). */
const SRC = (tag: string) => `export interface Line { qty: number; product?: { price: { amount: number } } }
export const tag = ${JSON.stringify(tag)};
export function checkout(lines: Line[]): number { const t = total(lines); if (t < 0) throw new RangeError("negative"); return t; }
function total(lines: Line[]): number { let n = 0; for (const l of lines) n += lineAmount(l); return n; }
function lineAmount(l: Line): number { const p = unitPrice(l); if (p < 0) throw new RangeError("negative"); return p * l.qty; }
function unitPrice(l: Line): number { const a = priceOf(l); if (Number.isNaN(a)) throw new TypeError("nan"); return a; }
function priceOf(l: Line): number {
  const amount = l.product!.price.amount;
  return amount;
}
export async function checkoutLater(lines: Line[]): Promise<number> { await Promise.resolve(); const t = checkout(lines); return t; }
export function audit(l: Line): number[] { return [total([l]), lineAmount(l), unitPrice(l), priceOf(l)]; }
`;
const THROW_LINE = SRC("x").split("\n").findIndex((l) => l.includes("l.product!.price.amount")) + 1;

/** A Vite 8 build of the app (`sourcemapDebugIds`), as an app's CI makes it, into `<root>/<served>`. */
async function viteBuild(tag: string, served = "dist"): Promise<{ out: string; js: string; name: string }> {
  const root = join(dir, `vite-${tag}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), `<!doctype html><script type="module" src="./main.ts"></script>`);
  writeFileSync(join(root, "main.ts"), `${SRC(tag)}\n(globalThis as any).__shop = { checkout, checkoutLater, audit, tag };\n`);
  const { build } = await import(join(APP_DIR, "node_modules/vite/dist/node/index.js"));
  const out = join(root, served);
  await build({ root, configFile: false, logLevel: "silent", build: { outDir: out, emptyOutDir: true, sourcemap: true, minify: true, modulePreload: { polyfill: false }, rollupOptions: { output: { sourcemapDebugIds: true } } } });
  const name = `assets/${readdirSync(join(out, "assets")).find((f) => f.endsWith(".js"))!}`;
  return { out, js: join(out, name), name };
}

/**
 * A Bun build of the app with no runtime debug-ID snippet. Its frames name the bundle under `<root>/<served>/`, so by
 * the one name rule (P4 C6) a bare upload name never matches them: the upload runs from `root`, the served directory's
 * parent, so the names carry `<served>/`. The hash is fixed per tag.
 */
async function bunBuild(tag: string, served = "dist"): Promise<{ out: string; root: string; js: string; name: string }> {
  const root = join(dir, `bun-${tag}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "main.ts"), SRC(tag));
  const out = join(root, served);
  const r = await Bun.build({ entrypoints: [join(root, "main.ts")], outdir: out, minify: true, sourcemap: "external", naming: `[name]-a1${new Bun.CryptoHasher("sha1").update(tag).digest("hex").slice(0, 6)}.[ext]`, target: "browser", format: "esm" });
  if (!r.success) throw new Error(String(r.logs));
  const name = readdirSync(out).find((f) => f.endsWith(".js"))!;
  return { out, root, js: join(out, name), name };
}

/** The bundle's error captured by @mue/telemetry and sent through the gate; returns once the gate has forwarded it. */
async function capture(p: { dsn: string }, s: ReturnType<typeof stack>, fn: () => unknown, release: string): Promise<void> {
  const client = init({ dsn: p.dsn, release, environment: "production", transport: s.transport, autoCapture: false });
  client.addBreadcrumb({ category: "ui.action", message: "click Checkout", timestamp: Date.now() / 1000 });
  try {
    await fn();
  } catch (e) {
    client.captureException(e);
  }
  expect(await client.flush(10_000)).toBe(true);
  await s.gate.flush();
}

const issuesOf = (projectId: string) => env.tsql<{ id: string; grouping_version: number; events: string; thread_id: string | null }[]>`
  select id, grouping_version, events, thread_id from telemetry.error_issues where project_id = ${projectId} order by first_seen`;
const latest = async (projectId: string) => (await env.tsql<{ sym_status: string | null; frames_sym: any }[]>`
  select sym_status, frames_sym from telemetry.error_events where project_id = ${projectId} order by received_at desc limit 1`)[0]!;
const counted = async (projectId: string, category: string) => Object.fromEntries((await env.tsql<{ reason: string; n: string }[]>`
  select reason, sum(count)::text as n from telemetry.ingest_drops where project_id = ${projectId} and category = ${category} group by 1`).map((r) => [r.reason, Number(r.n)]));

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  // The real path: a stack names it, and `_sentryDebugIds` and the uploaded names must too when TMPDIR is a symlink.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mue-e2e-p3-")));
  await apply(env, ada, {
    ...issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs"),
    "people/members/bob.yaml": "id: mb_telbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/zed.yaml": "id: mb_telzed\nname: Zed\nkind: human\nrole: member\nteams: [people]\n",
  });
  // Bob posts in the issues channel (uploads, as with releases); Zed only reads it.
  await apply(env, ada, { "channels/eng/bugs/channel.yaml": `${issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs")["channels/eng/bugs/channel.yaml"]!.replace("    work: [member:triage]\n", "    work: [member:triage]\n    post: [member:bob]\n    read: [member:bob, member:zed]\n")}` });
  tokens.admin = await createSession(env.ctx, env.snap.byHandle.get("ada")!, "cli");
  tokens.bob = await createSession(env.ctx, env.snap.byHandle.get("bob")!, "cli");
  tokens.zed = await createSession(env.ctx, env.snap.byHandle.get("zed")!, "cli");
  gateCreds = await ok("admin", "POST", "/v1/telemetry/gates", { all_projects: true });
});
afterAll(async () => {
  await env.close();
  rmSync(dir, { recursive: true, force: true });
});

test("22 a Vite app (sourcemapDebugIds), uploaded then deployed: one issue whose thread shows the original file, line, function and 5 context lines", async () => {
  const p = await project("vite22");
  const b = await viteBuild("r1");
  const up = await uploadDir("bob", "vite22", "shop@1", b.out);
  expect(up.map((r) => [r.status, r.json.status])).toEqual([[200, "stored"]]);
  await import(b.js);
  const shop = (globalThis as any).__shop;
  const s = stack();
  await capture(p, s, () => shop.checkout([{ qty: 1 }]), "shop@1");
  const iss = await issuesOf(p.id);
  expect(iss.length).toBe(1);
  const ev = await latest(p.id);
  expect(ev.sym_status).toBe("ok");
  expect(ev.frames_sym[0].frames.at(-1)).toMatchObject({ function: "priceOf", lineno: THROW_LINE, mapped: true });
  await emitTransitions(env.ctx);
  const [th] = await issuesOf(p.id);
  const [msg] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th!.thread_id} order by created_at, id limit 1`;
  expect(msg!.body).toMatch(new RegExp(`at priceOf \\(\\S*main\\.ts:${THROW_LINE}:`));
  // 5 lines before, the line, 5 after.
  const ctx = msg!.body.split("\n").filter((l) => /^ {4}[ >] +\d+ \| /.test(l));
  expect(ctx.slice(0, 11).length).toBe(11);
  expect(msg!.body).toMatch(new RegExp(`> +${THROW_LINE} \\|   const amount = l\\.product!\\.price\\.amount;`));
  expect(msg!.body).toContain("ui.action: click Checkout");
}, 60_000);

test("23 the next release (new bundle hashes), the same bug: the same issue", async () => {
  const p = await project("vite23");
  const b1 = await viteBuild("r1-23");
  const b2 = await viteBuild("r2-23");
  expect(b1.name).not.toBe(b2.name);
  await uploadDir("bob", "vite23", "shop@1", b1.out);
  await uploadDir("bob", "vite23", "shop@2", b2.out);
  const s = stack();
  await import(b1.js);
  const shop1 = (globalThis as any).__shop;
  await capture(p, s, () => shop1.checkout([{ qty: 1 }]), "shop@1");
  await import(b2.js);
  const shop2 = (globalThis as any).__shop;
  await capture(p, s, () => shop2.checkoutLater([{ qty: 2 }]), "shop@2");
  const iss = await issuesOf(p.id);
  expect(iss.map((i) => [i.grouping_version, Number(i.events)])).toEqual([[2, 2]]);
}, 60_000);

test("24 a Bun app with no debug-ID snippet resolves by name (uploaded from its served directory's parent); with _sentryDebugIds set (@sentry/bun), by debug_meta", async () => {
  const p = await project("bun24");
  const b = await bunBuild("r24");
  await uploadDir("bob", "bun24", "bun@1", b.root);
  const mod = await import(b.js);
  const s = stack();
  await capture(p, s, () => mod.checkout([{ qty: 1 }]), "bun@1");
  expect((await latest(p.id)).sym_status).toBe("ok");
  // The official SDK in a child process, the gate on a port. The page's `_sentryDebugIds` maps a stack from the bundle
  // to its Debug ID; @sentry/core turns it into `debug_meta.images` for the bundle's file.
  const { artifacts } = await walkBuild(b.out);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => s.gate.fetch(req) });
  try {
    const script = join(dir, "sentry-child.ts");
    writeFileSync(script, `import * as Sentry from ${JSON.stringify(join(APP_DIR, "node_modules/@sentry/bun"))};
const mod = await import(${JSON.stringify(b.js)});
(globalThis as any)._sentryDebugIds = { ["Error\\n    at x (" + ${JSON.stringify(b.js)} + ":1:1)"]: ${JSON.stringify(artifacts[0]!.debugId)} };
Sentry.init({ dsn: ${JSON.stringify(`http://${p.key}@127.0.0.1:${server.port}/${p.num}`)}, release: "bun@1", environment: "production", defaultIntegrations: false });
try { mod.checkout([{ qty: 1 }]); } catch (e) { Sentry.captureException(e); }
await Sentry.flush(5000);
`);
    // Async: the gate answers from this process, so its event loop must keep running while the child sends.
    const child = Bun.spawn([process.execPath, script], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env["PATH"] ?? "", TMPDIR: tmpdir() } });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, err: code ? err.slice(-400) : "" }).toEqual({ code: 0, err: "" });
    await s.gate.flush();
  } finally {
    server.stop(true);
  }
  const rows = await env.tsql<{ payload: any; sym_status: string | null; frames_sym: any }[]>`
    select payload, sym_status, frames_sym from telemetry.error_events where project_id = ${p.id} and payload ? 'debug_meta'`;
  expect(rows.length).toBe(1);
  expect(rows[0]!.payload.debug_meta.images[0]).toMatchObject({ type: "sourcemap", debug_id: artifacts[0]!.debugId });
  expect(rows[0]!.sym_status).toBe("ok");
  expect(rows[0]!.frames_sym[0].frames.at(-1).function).toBe("priceOf");
}, 60_000);

test("25 an upload past the release cap, then a conflicting debug ID: both refused by name and counted; sourcemaps list shows them", async () => {
  const p = await project("cap25", "sourcemaps:\n  max_artifacts: 1\n");
  const b1 = await bunBuild("r25a");
  const b2 = await bunBuild("r25b");
  expect((await uploadDir("bob", "cap25", "r1", b1.out)).map((r) => r.json.status)).toEqual(["stored"]);
  const capped = await uploadDir("bob", "cap25", "r1", b2.out);
  expect(capped.map((r) => [r.status, r.json.code])).toEqual([[422, "release_cap"]]);
  // Other bytes under b1's Debug ID.
  const { artifacts } = await walkBuild(b1.out);
  const a = { ...artifacts[0]!, minSha256: "0".repeat(64) };
  const conflict = await api("bob", "POST", "/v1/telemetry/projects/cap25/sourcemaps", undefined, { bytes: uploadBody("cap25", "r2", a), headers: { "content-encoding": "gzip" } });
  expect([conflict.status, conflict.json.code]).toEqual([409, "debug_id_conflict"]);
  expect(await counted(p.id, "sourcemap")).toEqual({ release_cap: 1, debug_id_conflict: 1 });
  const list = await ok("zed", "GET", "/v1/telemetry/projects/cap25/sourcemaps");
  expect(list.last_24h).toEqual({ "sourcemap.debug_id_conflict": 1, "sourcemap.release_cap": 1 });
  expect(list.releases).toEqual([{ release: "r1", artifacts: 1, bytes: expect.any(Number) }]);
}, 60_000);

test("26 an event before its upload: no_map, counted, type + value grouping; after the upload the next is symbolicated", async () => {
  const p = await project("late26");
  const other = await bunBuild("r26-other");
  await uploadDir("bob", "late26", "other", other.out);
  const b = await bunBuild("r26");
  const mod = await import(b.js);
  const s = stack();
  await capture(p, s, () => mod.checkout([{ qty: 1 }]), "late@1");
  expect((await latest(p.id)).sym_status).toBe("no_map");
  expect(await counted(p.id, "symbolicate")).toEqual({ no_map: 1 });
  await uploadDir("bob", "late26", "late@1", b.root);
  await capture(p, s, () => mod.checkout([{ qty: 1 }]), "late@1");
  expect((await latest(p.id)).sym_status).toBe("ok");
  // The minified event grouped by type + value; the symbolicated one by its frames: the late upload's split (B21).
  expect((await issuesOf(p.id)).length).toBe(2);
}, 60_000);

test("27 a reader lists source maps and reads symbolicated frames in errors show; uploading takes posting in the issues channel", async () => {
  const p = await project("read27");
  const b = await bunBuild("r27");
  const denied = await uploadDir("zed", "read27", "r1", b.out);
  expect(denied.map((r) => r.status)).toEqual([403]);
  await uploadDir("bob", "read27", "r1", b.root);
  const mod = await import(b.js);
  await capture(p, stack(), () => mod.checkout([{ qty: 1 }]), "r1");
  const [iss] = await issuesOf(p.id);
  expect((await ok("zed", "GET", "/v1/telemetry/projects/read27/sourcemaps")).artifacts.length).toBe(1);
  const shown = await ok("zed", "GET", `/v1/telemetry/issues/${iss!.id}`);
  expect(shown.latest_event.sym_status).toBe("ok");
  expect(shown.latest_event.frames_sym[0].frames.at(-1).function).toBe("priceOf");
  expect((await api("zed", "POST", "/v1/telemetry/projects/read27/sourcemaps/delete", { release: "r1" })).status).toBe(403);
}, 60_000);

test("29 an app served under /static/: Vite's directory names resolve by name; a bare Bun bundle is no_map until uploaded from the parent directory, then the next event symbolicates", async () => {
  const p = await project("static29");
  const v = await viteBuild("r29", "static");
  expect(v.js).toContain("/static/assets/");
  expect((await uploadDir("bob", "static29", "shop@1", v.out)).map((r) => r.json.status)).toEqual(["stored"]);
  await import(v.js);
  const shop = (globalThis as any).__shop;
  const s = stack();
  await capture(p, s, () => shop.checkout([{ qty: 1 }]), "shop@1");
  expect((await latest(p.id)).sym_status).toBe("ok");
  // The bare name (`main-….js`) never matches a file under /static/.
  const b = await bunBuild("r29", "static");
  expect((await uploadDir("bob", "static29", "bun@1", b.out)).map((r) => [r.json.status, r.json.name])).toEqual([["stored", b.name]]);
  const mod = await import(b.js);
  await capture(p, s, () => mod.checkout([{ qty: 1 }]), "bun@1");
  expect((await latest(p.id)).sym_status).toBe("no_map");
  // Uploaded again from the served directory's parent: the same bytes (`same`) now carry the directory in their name.
  expect((await uploadDir("bob", "static29", "bun@1", b.root)).map((r) => [r.json.status, r.json.name])).toEqual([["same", `static/${b.name}`]]);
  await capture(p, s, () => mod.checkout([{ qty: 1 }]), "bun@1");
  const ev = await latest(p.id);
  expect(ev.sym_status).toBe("ok");
  expect(ev.frames_sym[0].frames.at(-1)).toMatchObject({ function: "priceOf", lineno: THROW_LINE, mapped: true });
}, 60_000);
