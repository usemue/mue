// P3's sections of the shared telemetry benchmark (ADR 0018 "P3"): B18 uploads,
// B19 symbolication correctness, B20 cost, cold churn and warm load, B21 grouping v2 parity, B22 the agent-diagnosis
// experiment
// (scripts/telemetry-diagnosis.ts). They get scripts/telemetry-bench.ts's helpers as a `Kit`, call the product only
// through its HTTP API, its CLI and its exported entry points, and never change B1–B17.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { MapCache, mapCost, parseMap, SOURCEMAP_LIMITS, symbolicate, type ParsedMap } from "../src/telemetry/sourcemap.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { parseStack } from "../src/sdk/core.ts";
import { buildBundle, listBugs, prepareWorkspace, runTrigger, indexHtml } from "../test/fixtures/telemetry/diagnosis/lib.ts";
import { CHROMIUM, issuesChannelFiles } from "../test/telemetry-mock.ts";
import type { Kit } from "./telemetry-bench-p2.ts";
import { analyse, buildIssues, corpusProblems, prepareProjects, runAgents } from "./telemetry-diagnosis.ts";
import { loadCorpus } from "./telemetry-corpus.ts";

type Rec = Record<string, unknown>;
const APP = join(import.meta.dir, "..");
const CLI = join(APP, "src/cli/main.ts");
const QB = join(APP, "test/fixtures/telemetry/p3-querybar");

const SCALES_P3 = {
  smoke: { qbEvents: 50_000, qbIssues: 25_000, qbReleases: 50, pgbenchSeconds: 3, b20aSeconds: 3, b20bSeconds: 30, b20dSeconds: 15, churnMaps: 60, churnPerMin: 500, microN: 50, b22Bugs: ["b02", "b01", "b03"], b22Runs: 1 },
  full: { qbEvents: 1_000_000, qbIssues: 500_000, qbReleases: 500, pgbenchSeconds: 8, b20aSeconds: 60, b20bSeconds: 300, b20dSeconds: 60, churnMaps: 500, churnPerMin: 500, microN: 500, b22Bugs: null, b22Runs: 3 },
} as const;
const HUGE = "gate_limits: { key: 1000000000, fingerprint: 1000000000 }\n";
/** B20(d)'s bar on the synchronous symbolication of 100 events × 250 frames on a ≥ 4 MB map (c6e9f061 took ~1.3 s). */
const B20D_SYNC_MS = 400;
/** B20(d) end to end: deep events a second, and what symbolicating them may add to the probe's p99 over the same events
 * into a project with no maps (ingesting 32 KB, 250-frame events costs the loop on its own). */
const B20D_RATE = 50;
const B20D_PROBE_ADDED_MS = 50;

export function p3Sections(k: Kit) {
  const scale = SCALES_P3[k.scaleName];
  const { log, round, quantile } = k;
  const sleep = (ms: number) => Bun.sleep(ms);
  type MueH = Awaited<ReturnType<Kit["startMue"]>>;

  /** `mue …` against a bench server, as CI would run it. */
  const cli = (mue: MueH, args: string[], cwd = APP) => {
    const home = join(k.RUN, "cli-home");
    mkdirSync(home, { recursive: true });
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, env: { PATH: process.env["PATH"] ?? "", HOME: home, TMPDIR: k.TMP, MUE_CONFIG_DIR: home, MUE_SERVER: mue.url, MUE_TOKEN: mue.token }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  /** One raw upload request (B18a's hostile rows). */
  const upload = async (mue: MueH, slug: string, body: Uint8Array, headers: Record<string, string> = {}) => {
    const res = await fetch(`${mue.url}/v1/telemetry/projects/${slug}/sourcemaps`, { method: "POST", headers: { authorization: `Bearer ${mue.token}`, "content-type": "application/json", "content-encoding": "gzip", ...headers }, body: body as BodyInit });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Rec };
  };
  const gz = (o: unknown) => new Uint8Array(gzipSync(JSON.stringify(o)));
  /** A Sentry envelope as an SDK posts it to the gate. */
  const envelope = (gate: { url: string }, p: { num: number; key: string }, ev: TelemetryEvent) => ({
    url: `${gate.url}/api/${p.num}/envelope/`,
    init: { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}, sentry_client=mue-bench/1` }, body: `${JSON.stringify({ event_id: ev.event_id, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(ev)}\n` } as RequestInit,
  });
  const send = async (gate: { url: string }, p: { num: number; key: string }, ev: TelemetryEvent) => {
    const t = envelope(gate, p, ev);
    const r = await fetch(t.url, t.init);
    return r.status;
  };
  const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
  const baseEvent = (o: Partial<TelemetryEvent> = {}): TelemetryEvent => ({ event_id: hex(16), timestamp: Date.now() / 1000, platform: "javascript", level: "error", release: "bench@1", environment: "production", ...o });
  const waitStored = (mue: MueH, projectId: string, n: number, timeoutMs = 60_000) =>
    k.waitFor(`${n} events in ${projectId}`, async () => {
      const [r] = await mue.sql<{ n: string }[]>`select count(*) as n from telemetry.error_events where project_id = ${projectId}`;
      return Number(r!.n) >= n ? Number(r!.n) : null;
    }, timeoutMs, 250);
  const issueCount = async (mue: MueH, projectId: string) => Number((await mue.sql<{ n: string }[]>`select count(*) as n from telemetry.error_issues where project_id = ${projectId}`)[0]!.n);
  const symDrops = async (mue: MueH, projectId: string) => Object.fromEntries((await mue.sql<{ reason: string; n: string }[]>`
    select reason, sum(count)::text as n from telemetry.ingest_drops where project_id = ${projectId} and category = 'symbolicate' group by 1`).map((r) => [r.reason, Number(r.n)]));

  /** A minified Bun build of a small module with a deep shared stack (see test/telemetry-p3-server.test.ts). */
  async function fixtureBuild(dir: string, tag: string): Promise<{ out: string; js: string; name: string }> {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/cart.ts"), `export interface Item { price: { amount: number } }
export class Cart {
  items: Item[] = [];
  total(): number { const n = sum(this.items); if (n < 0) throw new RangeError("neg"); return n; }
}
function sum(items: Item[]): number { let n = 0; for (const i of items) n += lineTotal(i); return n; }
function lineTotal(i: Item): number { const v = priceOf(i); if (v < 0) throw new RangeError("neg"); return v; }
export function priceOf(i: Item): number { const a = amountOf(i); if (Number.isNaN(a)) throw new TypeError("nan"); return a; }
function amountOf(i: Item): number { const a = i.price.amount; return a; }
export const later = async (c: Cart) => { await Promise.resolve(); const t = c.total(); return t; };
export function audit(c: Cart): number[] { const i = c.items[0]!; return [sum(c.items), lineTotal(i), priceOf(i), amountOf(i)]; }
`);
    writeFileSync(join(dir, "src/main.ts"), `import { Cart, later } from "./cart.ts";\nexport { audit } from "./cart.ts";\nexport const tag = ${JSON.stringify(tag)};\nexport function viaSync() { const c = new Cart(); c.items.push({} as never); return c.total(); }\nexport async function viaAwait() { const c = new Cart(); c.items.push({} as never); return await later(c); }\n`);
    const out = join(dir, "out");
    const r = await Bun.build({ entrypoints: [join(dir, "src/main.ts")], outdir: out, minify: true, sourcemap: "external", naming: "assets/[name]-[hash].[ext]", target: "browser", format: "esm" });
    if (!r.success) throw new Error(String(r.logs));
    const name = `assets/${readdirSync(join(out, "assets")).find((f) => f.endsWith(".js"))!}`;
    return { out, js: join(out, name), name };
  }
  /** The fixture's error, its frames rewritten to the URL a browser would report (`https://shop.example/<name>`). */
  async function fixtureEvent(b: { out: string; js: string }, how: "viaSync" | "viaAwait", release: string): Promise<TelemetryEvent> {
    const mod = await import(b.js);
    let err: Error | undefined;
    try {
      await mod[how]();
    } catch (e) {
      err = e as Error;
    }
    const frames = parseStack(err!.stack).filter((f) => f.filename?.startsWith(b.out)).map((f) => {
      const url = `https://shop.example/${f.filename!.slice(b.out.length + 1)}`;
      return { ...f, filename: url, abs_path: url, in_app: true };
    });
    return baseEvent({ release, exception: { values: [{ type: err!.name, value: err!.message, stacktrace: { frames } }] } });
  }

  /** Mue's own web build with Vite and `sourcemapDebugIds` into `outDir`. */
  async function viteWithMaps(outDir: string): Promise<{ ok: boolean; reason?: string }> {
    const cfg = join(k.RUN, "vite.p3.config.ts");
    writeFileSync(cfg, `import base from ${JSON.stringify(join(APP, "vite.config.ts"))};\nimport { mergeConfig } from ${JSON.stringify(join(APP, "node_modules/vite/dist/node/index.js"))};\nexport default mergeConfig(base, { build: { outDir: ${JSON.stringify(outDir)}, emptyOutDir: true, sourcemap: true, rollupOptions: { output: { sourcemapDebugIds: true } } } });\n`);
    const gitDir = Bun.spawnSync(["git", "rev-parse", "--absolute-git-dir"], { cwd: APP }).stdout.toString().trim();
    const r = Bun.spawnSync([process.execPath, join(APP, "node_modules/vite/bin/vite.js"), "build", "--config", cfg, "--configLoader", "native", "--logLevel", "error"], { cwd: APP, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: k.TMP, GIT_DIR: gitDir }, stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 ? { ok: true } : { ok: false, reason: r.stderr.toString().slice(-400) };
  }

  // ---- B18 uploads ------------------------------------------------------------------------------------------------

  async function b18(): Promise<Rec> {
    const mue = await k.startMue();
    const out: Rec = {};
    // (a) every hostile-upload and edge-limit row, refused by name and counted (0 gaps)
    const p = await mue.project("b18a", { policy: "sourcemaps:\n  max_artifacts: 2\n" });
    const map = (o: Rec = {}) => JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: ["x"], names: [], mappings: "AAAA", ...o });
    const base = (o: Rec = {}) => ({ release: "r1", name: "a-1a2b3c4d.js", debug_id: "11111111-1111-1111-1111-111111111111", min_sha256: "a".repeat(64), map: map(), ...o });
    const rows: [string, () => Promise<{ status: number; json: Rec }>, string][] = [
      ["not JSON", () => upload(mue, "b18a", gz(base({ map: "{" }))), "bad_map"],
      ["version 2", () => upload(mue, "b18a", gz(base({ map: map({ version: 2 }) }))), "bad_map"],
      ["mappings not a string", () => upload(mue, "b18a", gz(base({ map: map({ mappings: 1 }) }))), "bad_map"],
      ["sources over 5000", () => upload(mue, "b18a", gz(base({ map: map({ sources: Array.from({ length: 5001 }, (_, i) => `s${i}`) }) }))), "bad_map"],
      ["names over 200k", () => upload(mue, "b18a", gz(base({ map: map({ names: Array.from({ length: 200_001 }, () => "n") }) }))), "bad_map"],
      ["debugId mismatch", () => upload(mue, "b18a", gz(base({ map: map({ debugId: "22222222222222222222222222222222" }) }))), "debug_id_mismatch"],
      // fetch sets content-length from the body, so the wire cap is shown with a real body: incompressible bytes, gzipped.
      ["over 8 MB gzip", () => upload(mue, "b18a", new Uint8Array(gzipSync(randomBytes(8 * 1024 * 1024 + 4096)))), "too_large"],
      ["over 16 MB inflated (bomb)", () => upload(mue, "b18a", new Uint8Array(gzipSync(new Uint8Array(16 * 1024 * 1024 + 200 * 1024)))), "too_large"],
      ["a path-like name", () => upload(mue, "b18a", gz(base({ name: "../../etc/passwd.js" }))), "bad_name"],
      ["first upload", () => upload(mue, "b18a", gz(base())), "stored"],
      ["conflicting bytes, same ID", () => upload(mue, "b18a", gz(base({ min_sha256: "b".repeat(64) }))), "debug_id_conflict"],
      ["second artifact", () => upload(mue, "b18a", gz(base({ debug_id: "33333333333333333333333333333333", name: "b-1a2b3c4d.js" }))), "stored"],
      ["past max_artifacts", () => upload(mue, "b18a", gz(base({ debug_id: "44444444444444444444444444444444", name: "c-1a2b3c4d.js" }))), "release_cap"],
    ];
    const results: Rec[] = [];
    let refusals = 0;
    for (const [what, run, want] of rows) {
      const r = await run();
      const got = String(r.json["code"] ?? r.json["status"] ?? r.status);
      if (got !== "stored" && got !== "same") refusals++;
      results.push({ what, want, got, status: r.status, ok: got === want });
    }
    // The per-minute cap: 600 cheap refusals, then 429.
    const flood = await mue.project("b18rate");
    const bad = gz({ release: "r", name: "../x.js", debug_id: "5".repeat(32), min_sha256: "e".repeat(64), map: "{}" });
    for (let i = 0; i < 600; i++) await upload(mue, "b18rate", bad);
    const r429 = await upload(mue, "b18rate", bad);
    const counted = async (id: string) => Number((await mue.sql<{ n: string }[]>`select coalesce(sum(count), 0)::text as n from telemetry.ingest_drops where project_id = ${id} and category = 'sourcemap'`)[0]!.n);
    const gaps = refusals - (await counted(p.id)) + (601 - (await counted(flood.id)));
    out["a"] = { rows: results, all_named: results.every((r) => r["ok"]), rate_limited: { status: r429.status, code: r429.json["code"], retry_after: r429.json["retry_after"] }, refusals: refusals + 601, gaps };
    // Caps enforced elsewhere, by tests named in the plan: the release-bytes cap (policy), the 600/min cap above.

    // (b) Mue's own web build (Vite, sourcemapDebugIds) and a Bun build, uploaded with the CLI
    const web = join(k.RUN, "b18-web");
    const v = await viteWithMaps(web);
    const builds: Rec = {};
    const up = async (slug: string, dir: string, release: string) => {
      const t = performance.now();
      const r = cli(mue, ["telemetry", "sourcemaps", "upload", dir, "--project", slug, "--release", release, "--json"]);
      const seconds = round((performance.now() - t) / 1000, 2);
      const j = r.code === 0 || r.out.trim().startsWith("{") ? JSON.parse(r.out || "{}") : null;
      return { code: r.code, seconds, artifacts: j?.artifacts?.length ?? null, bytes: (j?.artifacts ?? []).reduce((n: number, a: Rec) => n + Number(a["bytes"] ?? 0), 0), statuses: Object.fromEntries(Object.entries((j?.artifacts ?? []).reduce((m: Rec, a: Rec) => ((m[String(a["status"])] = Number(m[String(a["status"])] ?? 0) + 1), m), {}))), unmapped: j?.unmapped?.length ?? null, err: r.code ? r.err.slice(-300) : undefined };
    };
    await mue.project("b18web");
    builds["vite_web"] = v.ok ? await up("b18web", web, "web@1") : { status: "skip", reason: v.reason };
    // Mue's own main map against the `too_large` limit (P3-25): printed, no bar (it sits near the limit today).
    if (v.ok) {
      const assets = join(web, "assets");
      const main = readdirSync(assets).filter((f) => /^index-.*\.js$/.test(f))[0]!;
      const text = readFileSync(join(assets, `${main}.map`), "utf8");
      const c = mapCost(text.length, JSON.parse(text));
      const limit = SOURCEMAP_LIMITS.cacheBytes / 2;
      (builds["vite_web"] as Rec)["main_map"] = { file: `${main}.map`, text_bytes: text.length, estimate: c.parsed + c.growth, limit, used_pct: round((100 * (c.parsed + c.growth)) / limit, 1) };
    }
    const bunDir = join(k.RUN, "b18-bun");
    prepareWorkspace(null, bunDir, { hidden: false });
    buildBundle(bunDir);
    await mue.project("b18bun");
    builds["bun_shopkit"] = await up("b18bun", join(bunDir, "dist"), "shopkit@1");
    out["b"] = builds;
    // (c) idempotent re-upload: every artifact `same`, no new rows
    const before = Number((await mue.sql<{ n: string }[]>`select count(*)::text as n from telemetry.sourcemaps`)[0]!.n);
    const again = v.ok ? await up("b18web", web, "web@1") : null;
    const after = Number((await mue.sql<{ n: string }[]>`select count(*)::text as n from telemetry.sourcemaps`)[0]!.n);
    out["c"] = { statuses: again?.statuses ?? null, rows_before: before, rows_after: after };
    await mue.stop();

    // (f) Q1–Q5 at scale against the real migration
    out["f"] = await queryBar();
    const f = out["f"] as Rec;
    const bars: Record<string, number> = { q1: 50, q2: 5, q3: 5, q4: 50, q5: 5 };
    const fOk = Object.entries(bars).every(([q, bar]) => typeof (f[q] as Rec | undefined)?.["p99_ms"] === "number" && ((f[q] as Rec)["p99_ms"] as number) < bar);
    const a = out["a"] as Rec;
    const c = out["c"] as Rec;
    const pass = a["all_named"] === true && a["gaps"] === 0 && (a["rate_limited"] as Rec)["status"] === 429 && fOk && (c["statuses"] === null || (Object.keys(c["statuses"] as Rec).join() === "same" && c["rows_before"] === c["rows_after"]));
    return { status: pass ? "pass" : "fail", ...out, bars_p99_ms: bars };
  }

  /** B18f: the explore generator adapted to the real 0056 schema, then Q1–Q5 under pgbench (one client). */
  async function queryBar(): Promise<Rec> {
    const mue = await k.startMue();
    // One connection with no statement timeout: the load's statements run for minutes at full scale.
    const sql = await mue.sql.reserve();
    await sql`set statement_timeout = 0`;
    const [conn] = await sql<{ dir: string; port: string; db: string }[]>`
      select split_part(current_setting('unix_socket_directories'), ',', 1) as dir, current_setting('port') as port, current_database() as db`;
    const { dir, port, db } = conn!;
    const E = scale.qbEvents;
    const I = scale.qbIssues;
    const R = scale.qbReleases;
    const t0 = performance.now();
    log(`B18f load ${E} events, ${I} issues, ${10 * R * 50} maps`);
    await sql.unsafe(`insert into telemetry.projects (id, slug, title) select 'tp_'||p, 'tp-'||p, 'tp '||p from generate_series(1,10) p`);
    await sql.unsafe(`insert into telemetry.releases (project_id, version, sha) select 'tp_'||p, 'v'||r, md5(p||'-'||r) from generate_series(1,10) p, generate_series(1,${R}) r`);
    await sql.unsafe(`insert into telemetry.error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen, events)
      select 'ei_'||i, 'tp_'||(i%10+1), md5('fp'||i), case when i%3=0 then 1 else 2 end, 'TypeError', 'src/app.ts in run', 'error', 'javascript', now(), now(), 100 from generate_series(1,${I}) i`);
    await sql.unsafe(`insert into telemetry.sourcemaps (project_id, debug_id, release, name, map_bytes, min_sha256, map_sha256, file_key)
      select 'tp_'||p, md5(p||'/'||r||'/'||a)::uuid, 'v'||r, 'assets/chunk-'||r||'-'||a||'.js', 400000, md5(a::text), md5(r::text), 'fl_x' from generate_series(1,10) p, generate_series(1,${R}) r, generate_series(1,50) a`);
    await sql.unsafe(`select telemetry.ensure_partition('2026-11-10'::date + d) from generate_series(0,30) d`);
    await sql.unsafe(`insert into telemetry.error_events (project_id, received_at, event_id, issue_id, release, environment, platform, flags, payload, frames_sym, sym_status)
      select 'tp_'||(i%10+1), '2026-11-10'::timestamptz + (i * interval '1 second' * ${2_592_000 / E}), md5('e'||i)::uuid, 'ei_'||(i%${I}+1), 'v'||(i%${R}+1), 'production', 'javascript',
      '{"new-checkout":true,"beta":"b"}'::jsonb,
      jsonb_build_object('exception', jsonb_build_object('values', jsonb_build_array(jsonb_build_object('type','TypeError','value','Cannot read properties of undefined (reading ''id'')',
         'stacktrace', jsonb_build_object('frames', (select jsonb_agg(jsonb_build_object('filename','https://app.example.com/assets/index-CHENAvC-.js','function','a'||k,'lineno',1,'colno',1000+k*37,'in_app',true)) from generate_series(1,12) k))))),
         'breadcrumbs', (select jsonb_agg(jsonb_build_object('category','ui.click','message','button#save '||k,'timestamp',k)) from generate_series(1,20) k)),
      jsonb_build_array(jsonb_build_object('frames', (select jsonb_agg(jsonb_build_object('filename','src/features/checkout/cart-'||k||'.ts','function','applyDiscount'||k,'lineno',40+k,'colno',12,'in_app',true,'mapped',true,'pre_context',jsonb_build_array('  const x = a;','  if (!x) return;'),'context_line','  return order.items[i].id;','post_context',jsonb_build_array('}',''))) from generate_series(1,12) k))),
      'ok' from generate_series(1,${E}) i`);
    await sql.unsafe("analyze");
    const loadSeconds = round((performance.now() - t0) / 1000, 1);
    const out: Rec = { events: E, issues: I, maps: 10 * R * 50, load_seconds: loadSeconds };
    const qdir = join(k.RUN, "qb");
    mkdirSync(qdir, { recursive: true });
    for (const q of ["q1", "q2", "q3", "q4", "q5"]) {
      // The explore queries, their random ranges scaled to this load.
      const text = readFileSync(join(QB, `${q}.sql`), "utf8").replace("random(1, 500000)", `random(1, ${I})`).replace("random(1, 499800)", `random(1, ${I - 200})`).replace("random(1, 500)", `random(1, ${R})`);
      writeFileSync(join(qdir, `${q}.sql`), text);
      for (const f of readdirSync(qdir).filter((x) => x.startsWith("pgbench_log"))) rmSync(join(qdir, f));
      const r = Bun.spawnSync(["pgbench", "-h", dir, "-p", port, "-n", "-c", "1", "-T", String(scale.pgbenchSeconds), "-f", join(qdir, `${q}.sql`), "-l", db], { cwd: qdir, stdout: "pipe", stderr: "pipe", env: { PATH: process.env["PATH"] ?? "", PGUSER: process.env["USER"] ?? "postgres" } });
      if (r.exitCode !== 0) {
        out[q] = { status: "fail", reason: r.stderr.toString().slice(-300) };
        continue;
      }
      const lat = readdirSync(qdir).filter((x) => x.startsWith("pgbench_log")).flatMap((f) => readFileSync(join(qdir, f), "utf8").trim().split("\n").map((l) => Number(l.split(" ")[2]) / 1000));
      out[q] = { n: lat.length, p50_ms: quantile(lat, 0.5), p99_ms: quantile(lat, 0.99) };
    }
    sql.release();
    await mue.stop();
    return out;
  }

  // ---- B19 symbolication correctness --------------------------------------------------------------------------------

  async function b19(): Promise<Rec> {
    const bugs = listBugs();
    const mue = await k.startMue();
    await mue.apply(issuesChannelFiles("eng/diag", "diag", "ch_teldiag", "bench"));
    const gc = await mue.gateNew();
    const projects = await prepareProjects(mue, bugs, "eng/diag");
    // Mue's own web bundle: 40 positions through the gate (synthetic frames at mapped generated positions).
    const web = join(k.RUN, "b19-web");
    const v = await viteWithMaps(web);
    // The 40 positions group together (same file, no function): the store cap out of the way so all 40 are kept.
    const webP = await mue.project("b19web", { policy: `${HUGE}store_per_minute: 1000\n` });
    if (v.ok) cli(mue, ["telemetry", "sourcemaps", "upload", web, "--project", "b19web", "--release", "web@1"]);
    // The debug_meta path and the event-before-upload path.
    const dm = await mue.project("b19dm", { policy: HUGE });
    const fx = await fixtureBuild(join(k.RUN, "b19fx"), "b19");
    cli(mue, ["telemetry", "sourcemaps", "upload", fx.out, "--project", "b19dm", "--release", "fx@1"]);
    const late = await mue.project("b19late", { policy: HUGE });
    // `late` needs a map of its own (else it never looks up): an unrelated one.
    const fx2 = await fixtureBuild(join(k.RUN, "b19fx2"), "b19-other");
    cli(mue, ["telemetry", "sourcemaps", "upload", fx2.out, "--project", "b19late", "--release", "fx@2"]);
    const gate = await k.startGate(mue.url, gc);
    const cache = join(k.RUN, "p3-b22-issues");
    const views = await buildIssues({ mue, gate, bugs, projects, work: join(k.RUN, "b19-work"), cacheDir: cache, log, cli: CLI });
    // Ground truth: the same patched app built unminified (a near-identity map) in Chromium, its innermost frame mapped
    // directly with trace-mapping, and V8's own function name for it.
    const pw = await import("playwright-core");
    const browser = await pw.chromium.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox"] });
    const rows: Rec[] = [];
    try {
      for (const bug of bugs) {
        const ws = join(k.RUN, `b19-truth-${bug.id}`);
        prepareWorkspace(bug, ws, { hidden: false });
        const r = await Bun.build({ entrypoints: [join(ws, "src/main.ts")], outdir: join(ws, "plain"), minify: false, sourcemap: "external", naming: "[name].[ext]", target: "browser", format: "iife" });
        if (!r.success) throw new Error(`unminified build ${bug.id}`);
        const js = join(ws, "plain/main.js");
        const html = indexHtml("main.js", bug.flags, `<script>window.__errs=[];addEventListener("error",(e)=>__errs.push(String(e.error&&e.error.stack)));addEventListener("unhandledrejection",(e)=>__errs.push(String(e.reason&&e.reason.stack)));</script>`);
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (new URL(req.url).pathname === "/main.js" ? new Response(Bun.file(js), { headers: { "content-type": "text/javascript" } }) : new Response(html, { headers: { "content-type": "text/html" } })) });
        let stack = "";
        try {
          const page = await browser.newPage();
          await page.goto(`http://127.0.0.1:${server.port}/`);
          await page.waitForTimeout(300);
          await runTrigger(page, bug.trigger);
          await page.waitForTimeout(300);
          stack = ((await page.evaluate(() => (window as any).__errs)) as string[])[0] ?? "";
          await page.close();
        } finally {
          server.stop(true);
        }
        const tf = parseStack(stack).findLast((f) => f.filename?.includes("/main.js"));
        const tm = new TraceMap(readFileSync(`${js}.map`, "utf8"));
        const pos = tf?.lineno ? originalPositionFor(tm, { line: tf.lineno, column: (tf.colno ?? 1) - 1 }) : null;
        const truthFile = pos?.source ? pos.source.replace(/^(\.\.\/)+/, "") : null;
        const vw = views.find((x) => x.bug === bug.id)!;
        const sym = vw.inner.sym as Rec | null;
        const v8fn = tf?.function && !/anonymous/.test(tf.function) ? tf.function.split(".").pop()! : null;
        const srcLine = truthFile && pos?.line ? (readFileSync(join(ws, truthFile), "utf8").split(/\r?\n/)[pos.line - 1] ?? "").slice(0, 300) : null;
        rows.push({
          bug: bug.id, sym_status: vw.sym_status, truth: { file: truthFile, line: pos?.line ?? null, function: v8fn }, mue: sym ? { file: sym["filename"], line: sym["lineno"], function: sym["function"] } : null,
          file_line_ok: !!sym && !!truthFile && String(sym["filename"]).endsWith(truthFile) && sym["lineno"] === pos?.line,
          function_ok: v8fn === null ? null : !!sym && sym["function"] === v8fn.replace(/\d+$/, ""),
          context_ok: !!sym && srcLine !== null && sym["context_line"] === srcLine,
        });
        rmSync(ws, { recursive: true, force: true });
      }
    } finally {
      await browser.close();
    }
    // Mue's own web bundle: 40 seeded mapped positions, one event each, by hashed name, against trace-mapping's own lookup.
    let webRows: Rec[] = [];
    if (v.ok) {
      const assets = join(web, "assets");
      const main = readdirSync(assets).filter((f) => /^index-.*\.js$/.test(f))[0]!;
      const tm = new TraceMap(readFileSync(join(assets, `${main}.map`), "utf8"));
      const segs: { line: number; column: number }[] = [];
      const { eachMapping } = await import("@jridgewell/trace-mapping");
      eachMapping(tm, (m) => {
        if (m.source && m.originalLine) segs.push({ line: m.generatedLine, column: m.generatedColumn });
      });
      let seed = 7;
      const pick = () => segs[(seed = (seed * 1103515245 + 12345) % 2 ** 31) % segs.length]!;
      const picks = Array.from({ length: 40 }, pick);
      for (const [i, s] of picks.entries()) {
        const url = `https://mue.example/assets/${main}`;
        await send(gate, webP, baseEvent({ release: "web@1", exception: { values: [{ type: "Error", value: `web position ${i}`, stacktrace: { frames: [{ filename: url, abs_path: url, lineno: s.line, colno: s.column + 1, in_app: true }] } }] } }));
      }
      await waitStored(mue, webP.id, 40).catch(() => 0);
      // every position must land: a missing one fails the section below
      const got = await mue.sql<{ payload: TelemetryEvent; frames_sym: any }[]>`select payload, frames_sym from telemetry.error_events where project_id = ${webP.id}`;
      webRows = got.map((g) => {
        const f = g.payload.exception!.values[0]!.stacktrace!.frames[0]!;
        const want = originalPositionFor(tm, { line: f.lineno!, column: f.colno! - 1 });
        const s = g.frames_sym?.[0]?.frames?.[0];
        return { ok: !!s?.mapped && s.lineno === want.line && s.colno === (want.column ?? -1) + 1 && String(s.filename).length > 0 };
      });
    }
    // debug_meta: frames on an unknown URL, resolved by the debug ID the event names (as @sentry/core sends it)
    const dmEvent = await fixtureEvent(fx, "viaSync", "fx@1");
    const dmId = cli(mue, ["telemetry", "sourcemaps", "list", "--project", "b19dm", "--json"]);
    const debugId = JSON.parse(dmId.out).artifacts[0]?.debug_id;
    const frames = dmEvent.exception!.values[0]!.stacktrace!.frames.map((f) => ({ ...f, filename: "https://cdn.example/app.js", abs_path: "https://cdn.example/app.js" }));
    await send(gate, dm, { ...dmEvent, debug_meta: { images: [{ type: "sourcemap", code_file: "https://cdn.example/app.js", debug_id: debugId }] }, exception: { values: [{ ...dmEvent.exception!.values[0]!, stacktrace: { frames } }] } });
    // before upload: a build whose map is not there yet
    await send(gate, late, await fixtureEvent(fx, "viaSync", "fx@1"));
    await waitStored(mue, dm.id, 1).catch(() => 0);
    await waitStored(mue, late.id, 1).catch(() => 0);
    const status = async (id: string) => (await mue.sql<{ s: string | null }[]>`select sym_status as s from telemetry.error_events where project_id = ${id} limit 1`)[0]?.s ?? null;
    const debugMeta = await status(dm.id);
    const beforeUpload = { status: await status(late.id), counted: await symDrops(mue, late.id) };
    await gate.stop();
    await mue.stop();
    const fl = rows.filter((r) => r["file_line_ok"]).length;
    const fnRows = rows.filter((r) => r["function_ok"] !== null);
    const fnOk = fnRows.filter((r) => r["function_ok"]).length;
    const ctx = rows.filter((r) => r["context_ok"]).length;
    const webOk = webRows.filter((r) => r["ok"]).length;
    const pass = fl === rows.length && fnOk >= 0.95 * fnRows.length && ctx === rows.length && (!v.ok || (webRows.length === 40 && webOk === 40)) && debugMeta === "ok" && beforeUpload.status === "no_map" && (beforeUpload.counted["no_map"] ?? 0) >= 1;
    return {
      status: pass ? "pass" : "fail", corpus: { throws: rows.length, file_line_correct: fl, functions_scored: fnRows.length, functions_correct: fnOk, context_byte_equal: ctx, rows },
      web_bundle: v.ok ? { positions: webRows.length, correct: webOk } : { status: "skip", reason: v.reason }, debug_meta_path: debugMeta, name_path: rows.every((r) => r["sym_status"] === "ok") ? "ok" : "see rows", before_upload: beforeUpload,
    };
  }

  // ---- B20 cost, cold churn and warm load ---------------------------------------------------------------------------

  /** Mue's own web bundle's largest map (Vite, ~4.9 MB) and its mapped generated positions, when it builds. */
  async function webMap(): Promise<{ path: string; text: string; url: string; segs: { line: number; column: number }[]; dir: string } | null> {
    const web = join(k.RUN, "b20-web");
    if (!existsSync(join(web, "assets")) && !(await viteWithMaps(web)).ok) return null;
    const big = readdirSync(join(web, "assets")).filter((f) => f.endsWith(".map")).map((f) => join(web, "assets", f)).sort((x, y) => readFileSync(y).length - readFileSync(x).length)[0];
    if (!big) return null;
    const text = readFileSync(big, "utf8");
    const segs: { line: number; column: number }[] = [];
    const { eachMapping } = await import("@jridgewell/trace-mapping");
    eachMapping(new TraceMap(text), (m) => {
      if (m.source) segs.push({ line: m.generatedLine, column: m.generatedColumn });
    });
    return { path: big, text, url: `https://mue.example/assets/${big.split("/").pop()!.replace(/\.map$/, "")}`, segs, dir: web };
  }

  async function b20(): Promise<Rec> {
    const out: Rec = {};
    const wm = await webMap();
    // B20B_MAP=web: the churn names copies of Mue's own web map (the decoded size the cache estimate is checked on).
    const churnWeb = process.env["B20B_MAP"] === "web" && wm ? wm : null;
    const mue = await k.startMue();
    const gc = await mue.gateNew();
    // (a) end to end, arm A envelopes: no maps vs a symbolicating corpus (warm cache), same load
    const plain = await mue.project("b20plain", { policy: HUGE });
    const symP = await mue.project("b20sym", { policy: HUGE });
    const fx = await fixtureBuild(join(k.RUN, "b20fx"), "b20");
    cli(mue, ["telemetry", "sourcemaps", "upload", fx.out, "--project", "b20sym", "--release", "fx@1"]);
    const evSym = await fixtureEvent(fx, "viaSync", "fx@1");
    const gate = await k.startGate(mue.url, gc, { pin: true });
    const target = (p: { num: number; key: string }) => (i: number) => envelope(gate, p, { ...evSym, event_id: `${hex(12)}${String(i).padStart(8, "0")}`.slice(0, 32) });
    log("B20a no maps");
    const a0 = await k.load(target(plain), 32, scale.b20aSeconds);
    log("B20a symbolicating");
    const a1 = await k.load(target(symP), 32, scale.b20aSeconds);
    out["a"] = { no_maps: a0, symbolicating: a1, stored_sym_ok: Number((await mue.sql<{ n: string }[]>`select count(*)::text as n from telemetry.error_events where project_id = ${symP.id} and sym_status = 'ok'`)[0]!.n) };
    // (b) cold churn: a forged client names `churnMaps` uploaded maps a minute, with the work-pool probe running
    // Every forged event its own group and the store cap out of the way: each one reaches Mue's ingest (else Mue's
    // store-cap directive has the gate drop them before symbolication, and nothing is churned).
    const churn = await mue.project("b20churn", { policy: `${HUGE}store_per_minute: 100000\n` });
    // Spread over releases under R6's caps (200 artifacts and 100 MB a release, P4 step 0): the web map is ~4.9 MB, 15 a
    // release, at most 300 (under the project's 2 GB); a synthetic one ~400 KB, 100 a release.
    const churnMaps = churnWeb ? Math.min(scale.churnMaps, 300) : scale.churnMaps;
    const perRelease = churnWeb ? 15 : 100;
    const churnRelease = (m: number) => `churn@${Math.floor(m / perRelease)}`;
    const webJson = churnWeb ? (JSON.parse(churnWeb.text) as Rec) : null;
    log(`B20b uploading ${churnMaps} ${churnWeb ? "web" : "synthetic"} maps`);
    const bigMap = (i: number) => {
      // ~400 KB each: one source of 4000 lines, a segment per line.
      const src = Array.from({ length: 4000 }, (_, l) => `export const v${l} = ${i} + ${l}; // padding padding padding padding padding padding padding`).join("\n");
      const mappings = Array.from({ length: 4000 }, (_, l) => (l === 0 ? "AAAA" : "AACA")).join(";");
      return JSON.stringify({ version: 3, sources: [`src/m${i}.ts`], sourcesContent: [src], names: [], mappings });
    };
    const ids: string[] = [];
    for (let i = 0; i < churnMaps; i++) {
      const id = `${hex(16)}`;
      ids.push(id);
      const map = webJson ? JSON.stringify({ ...webJson, debugId: id }) : bigMap(i);
      const r = await upload(mue, "b20churn", gz({ release: churnRelease(i), name: `assets/m${i}-1a2b3c4d.js`, debug_id: id, min_sha256: hex(32), map }));
      if (r.status !== 200) throw new Error(`churn upload ${i}: ${JSON.stringify(r.json)}`);
    }
    const rss = () => {
      try {
        return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${mue.pid}/status`, "utf8"))![1]) * 1024;
      } catch {
        return null;
      }
    };
    // The probe with nothing else on this server: the host's own noise, beside the churn's number. Reading rule (P3
    // revise): an idle p99 already over the 3 ms bar makes (b) unjudgeable on this host, so the idle probe re-runs (up to
    // 3 times, a minute apart) and (b) is judged only once it reads under the bar.
    let idle = await k.probe(mue, sleep(10_000));
    for (let t = 1; t < 3 && (idle.p99_ms ?? Infinity) > 3; t++) {
      log(`B20b idle probe p99 ${idle.p99_ms} ms > 3: unjudgeable, waiting a minute`);
      await sleep(60_000);
      idle = await k.probe(mue, sleep(10_000));
    }
    const rss0 = rss();
    let rssMax = rss0 ?? 0;
    const sampler = setInterval(() => (rssMax = Math.max(rssMax, rss() ?? 0)), 500);
    log(`B20b churn ${scale.churnPerMin}/min for ${scale.b20bSeconds} s`);
    const churnRun = (async () => {
      const total = Math.round((scale.churnPerMin * scale.b20bSeconds) / 60);
      const start = performance.now();
      let sent = 0;
      for (let i = 0; i < total; i++) {
        const wait = start + (i * 60_000) / scale.churnPerMin - performance.now();
        if (wait > 1) await sleep(wait);
        const m = i % churnMaps;
        const url = `https://forged.example/assets/m${m}-1a2b3c4d.js`;
        const at = churnWeb ? churnWeb.segs[(i * 7919) % churnWeb.segs.length]! : { line: 1 + (i % 4000), column: 0 };
        const st = await send(gate, churn, baseEvent({ release: churnRelease(m), exception: { values: [{ type: `ChurnError${m}`, value: `churn ${m}`, stacktrace: { frames: [{ filename: url, abs_path: url, lineno: at.line, colno: at.column + 1, in_app: true }] } }] } }));
        if (st === 200) sent++;
      }
      return sent;
    })();
    const pr = await k.probe(mue, churnRun);
    clearInterval(sampler);
    const drops = await symDrops(mue, churn.id);
    const cap = 96 * 1024 * 1024;
    out["b"] = {
      judgeable: (idle.p99_ms ?? Infinity) <= 3,
      map: churnWeb ? { kind: "web", bytes: churnWeb.text.length, maps: churnMaps, per_release: perRelease } : { kind: "synthetic", maps: churnMaps, per_release: perRelease }, sent: pr.result, seconds: scale.b20bSeconds, probe_p50_ms: pr.p50_ms, probe_p99_ms: pr.p99_ms, probe_samples: pr.samples, idle_probe_p99_ms: idle.p99_ms, counted: drops,
      stored: Number((await mue.sql<{ n: string }[]>`select count(*)::text as n from telemetry.error_events where project_id = ${churn.id}`)[0]!.n),
      rss_start_mb: rss0 ? round(rss0 / 2 ** 20, 1) : null, rss_max_mb: round(rssMax / 2 ** 20, 1), rss_growth_mb: rss0 ? round((rssMax - rss0) / 2 ** 20, 1) : null, rss_bound_mb: round((cap * 1.25) / 2 ** 20, 1),
    };
    await gate.stop();
    await mue.stop();
    // (c) per-event symbolication cost in-process (12 frames), cold (parse + map) and warm (cached): the fixture's small
    // map, and Mue's own web bundle's largest (Vite, as explore measured it) when it builds.
    if (wm) {
      const { text, url } = wm;
      const segs = wm.segs.slice(0, 5000);
      const frames = Array.from({ length: 12 }, (_, i) => ({ filename: url, abs_path: url, lineno: segs[(i * 397) % segs.length]!.line, colno: segs[(i * 397) % segs.length]!.column + 1, in_app: true }));
      const webEv = baseEvent({ exception: { values: [{ type: "Error", value: "x", stacktrace: { frames } }] } });
      const pmw = parseMap(text, "22222222-2222-2222-2222-222222222222", "fl_bench");
      out["c_web"] = { frames: 12, map_bytes: text.length, warm_us: k.micro(scale.microN * 4, () => symbolicate(webEv, () => pmw)), cold_us: k.micro(Math.max(5, scale.microN / 10), () => symbolicate(webEv, () => parseMap(text, "22222222-2222-2222-2222-222222222222", "fl_bench"))) };
    }
    const text = readFileSync(`${fx.js}.map`, "utf8");
    const pm: ParsedMap = parseMap(text, "11111111-1111-1111-1111-111111111111", "fl_bench");
    const ev = { ...evSym, exception: { values: [{ ...evSym.exception!.values[0]!, stacktrace: { frames: Array.from({ length: 12 }, () => evSym.exception!.values[0]!.stacktrace!.frames.at(-1)!) } }] } };
    const warm = k.micro(scale.microN * 10, () => symbolicate(ev, () => pm));
    const cold = k.micro(scale.microN, () => symbolicate(ev, () => parseMap(text, "11111111-1111-1111-1111-111111111111", "fl_bench")));
    out["c"] = { frames: 12, map_bytes: text.length, warm_us: warm, cold_us: cold, cache: new MapCache().maxBytes };
    // (d) warm load a public key can drive (P3-1): 100 events × 250 frames at distinct positions on the ≥ 4 MB web map,
    // in-process (the synchronous time, two batches of new positions), then end to end with the work-pool probe.
    if (wm) out["d"] = await b20d(wm);
    const b = out["b"] as Rec;
    const d = out["d"] as Rec | undefined;
    const rest = Number((b["counted"] as Rec)["budget"] ?? 0) > 0 && (b["rss_growth_mb"] === null || (b["rss_growth_mb"] as number) <= (b["rss_bound_mb"] as number)) && (!d || d["status"] === "pass");
    const probeOk = typeof b["probe_p99_ms"] === "number" && (b["probe_p99_ms"] as number) <= 3;
    // The probe is judged only against a quiet idle probe on the same server (the reading rule above); RSS, the budget
    // and (d) are judged either way.
    return { status: !rest ? "fail" : !b["judgeable"] ? "unjudgeable" : probeOk ? "pass" : "fail", ...out };
  }

  async function b20d(wm: NonNullable<Awaited<ReturnType<typeof webMap>>>): Promise<Rec> {
    let seed = 20;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const deep = (url: string) => Array.from({ length: 250 }, () => {
      const s = wm.segs[Math.floor(rnd() * wm.segs.length)]!;
      return { filename: url, abs_path: url, lineno: s.line, colno: s.column + 1, in_app: true };
    });
    const batch = (url: string, tag: string) => Array.from({ length: 100 }, (_, i) => baseEvent({ release: "web@1", exception: { values: [{ type: `Deep${tag}${i}`, value: "deep", stacktrace: { frames: deep(url) } }] } }));
    const pm = parseMap(wm.text, "33333333-3333-3333-3333-333333333333", "fl_bench");
    const sync_ms: number[] = [];
    for (const tag of ["a", "b"]) {
      const evs = batch(wm.url, tag);
      const t = performance.now();
      for (const e of evs) symbolicate(e, () => pm);
      sync_ms.push(round(performance.now() - t, 1));
    }
    // P3-20: events of 10 exceptions × 30 frames (one frame budget per event), as many as one 1 MB ingest batch holds.
    const multiEvent = (tag: string, i: number) => baseEvent({ release: "web@1", exception: { values: Array.from({ length: 10 }, (_, j) => ({ type: `Multi${tag}${i}x${j}`, value: "deep", stacktrace: { frames: deep(wm.url).slice(0, 30) } })) } });
    const multiCount = Math.floor((1024 * 1024) / new TextEncoder().encode(JSON.stringify(multiEvent("m", 0))).byteLength);
    const multi_ms: number[] = [];
    for (const tag of ["m", "n"]) {
      const evs = Array.from({ length: multiCount }, (_, i) => multiEvent(tag, i));
      const t = performance.now();
      for (const e of evs) symbolicate(e, () => pm);
      multi_ms.push(round(performance.now() - t, 1));
    }
    // End to end, through the gate: the same stream of deep events (new positions each, `B20D_RATE` a second) into a
    // project with no maps, then into one whose map the CLI uploaded (warmed by one event), the probe running on each.
    const mue = await k.startMue();
    const gc = await mue.gateNew();
    const policy = `${HUGE}store_per_minute: 100000\n`;
    const plain = await mue.project("b20plaindeep", { policy });
    const p = await mue.project("b20deep", { policy });
    const up = cli(mue, ["telemetry", "sourcemaps", "upload", wm.dir, "--project", "b20deep", "--release", "web@1"]);
    const gate = await k.startGate(mue.url, gc, { pin: true });
    await send(gate, p, batch(wm.url, "w")[0]!);
    await waitStored(mue, p.id, 1).catch(() => 0);
    const idle = await k.probe(mue, sleep(5_000));
    const stream = (to: { num: number; key: string; id: string }, tag: string, base: number) => (async () => {
      const total = B20D_RATE * scale.b20dSeconds;
      const start = performance.now();
      const inFlight: Promise<number>[] = [];
      let sent = 0;
      for (let i = 0; i < total; i++) {
        const wait = start + (i * 1000) / B20D_RATE - performance.now();
        if (wait > 1) await sleep(wait);
        const e = baseEvent({ release: "web@1", exception: { values: [{ type: `Deep${tag}${i}`, value: "deep", stacktrace: { frames: deep(wm.url) } }] } });
        inFlight.push(send(gate, to, e).then((st) => (st === 200 ? (sent++, st) : st)));
      }
      await Promise.all(inFlight);
      await waitStored(mue, to.id, base + sent, 120_000).catch(() => 0);
      return sent;
    })();
    const arm = async (to: { num: number; key: string; id: string }, tag: string, base: number) => {
      const pr = await k.probe(mue, stream(to, tag, base));
      const statuses = Object.fromEntries((await mue.sql<{ s: string | null; n: string }[]>`select sym_status as s, count(*)::text as n from telemetry.error_events where project_id = ${to.id} group by 1`).map((r) => [r.s ?? "null", Number(r.n)]));
      return { sent: pr.result, statuses, probe_p50_ms: pr.p50_ms, probe_p99_ms: pr.p99_ms, probe_samples: pr.samples };
    };
    const noMaps = await arm(plain, "p", 0);
    const withMaps = await arm(p, "s", 1);
    await gate.stop();
    await mue.stop();
    const syncOk = Math.max(...sync_ms, ...multi_ms) <= B20D_SYNC_MS;
    const added = (withMaps.probe_p99_ms ?? Infinity) - (noMaps.probe_p99_ms ?? 0);
    const probeOk = added <= B20D_PROBE_ADDED_MS;
    return {
      status: syncOk && probeOk ? "pass" : "fail", map_bytes: wm.text.length, events: 100, frames: 250, sync_ms, multi: { events: multiCount, exceptions: 10, frames: 30, sync_ms: multi_ms }, sync_bar_ms: B20D_SYNC_MS, upload_exit: up.code,
      e2e: { rate_per_s: B20D_RATE, seconds: scale.b20dSeconds, idle_probe_p99_ms: idle.p99_ms, no_maps: noMaps, symbolicating: withMaps, probe_p99_added_ms: round(added, 2), probe_added_bar_ms: B20D_PROBE_ADDED_MS },
    };
  }

  // ---- B21 grouping v2 parity ---------------------------------------------------------------------------------------

  async function b21(): Promise<Rec> {
    const mue = await k.startMue();
    await mue.apply(issuesChannelFiles("eng/b21", "b21agent", "ch_telb21", "bench"));
    const gc = await mue.gateNew();
    const v2 = await mue.project("b21v2", { channel: "eng/b21", policy: HUGE });
    const v1 = await mue.project("b21v1", { channel: "eng/b21", policy: `${HUGE}grouping:\n  version: 1\n` });
    const fxA = await fixtureBuild(join(k.RUN, "b21a"), "b21-r1");
    const fxB = await fixtureBuild(join(k.RUN, "b21b"), "b21-r2");
    for (const slug of ["b21v2", "b21v1"]) {
      cli(mue, ["telemetry", "sourcemaps", "upload", fxA.out, "--project", slug, "--release", "r1"]);
      cli(mue, ["telemetry", "sourcemaps", "upload", fxB.out, "--project", slug, "--release", "r2"]);
    }
    const noMaps = await mue.project("b21nomaps", { policy: HUGE });
    const late = await mue.project("b21late", { policy: HUGE });
    const loop = await mue.project("b21loop", { channel: "eng/b21", policy: HUGE });
    const corpusV2 = await mue.project("b21c2", { policy: HUGE });
    const corpusV1 = await mue.project("b21c1", { policy: `${HUGE}grouping:\n  version: 1\n` });
    const upgrade = await mue.project("b21up", { policy: `${HUGE}grouping:\n  version: 1\n` });
    const gate = await k.startGate(mue.url, gc);
    const out: Rec = {};
    // sync vs await, and the same code in two releases (new bundle hashes)
    const sync = await fixtureEvent(fxA, "viaSync", "r1");
    const awaited = await fixtureEvent(fxA, "viaAwait", "r1");
    const nextRelease = await fixtureEvent(fxB, "viaSync", "r2");
    // Partial (P3-5): the same throw site reached through an in-app chunk no map covers (left minified, skipped by v2).
    const fs = sync.exception!.values[0]!.stacktrace!.frames;
    const vendor = { filename: "https://shop.example/assets/vendor-9f8e7d6c.js", abs_path: "https://shop.example/assets/vendor-9f8e7d6c.js", function: "t", lineno: 1, colno: 9, in_app: true };
    const partial = { ...sync, exception: { values: [{ ...sync.exception!.values[0]!, stacktrace: { frames: [...fs.slice(0, -1), vendor, fs.at(-1)!] } }] } };
    for (const p of [v2, v1, noMaps]) for (const e of [sync, awaited, nextRelease, partial]) await send(gate, p, { ...e, event_id: hex(16) });
    for (const p of [v2, v1, noMaps]) await waitStored(mue, p.id, 4).catch(() => 0);
    const partialStatus = (await mue.sql<{ n: string }[]>`select count(*)::text as n from telemetry.error_events where project_id = ${v2.id} and sym_status = 'partial'`)[0]!.n;
    out["sync_await_releases"] = { v2_issues: await issueCount(mue, v2.id), v1_issues: await issueCount(mue, v1.id), no_maps_issues: await issueCount(mue, noMaps.id), events: 4, v2_partial_events: Number(partialStatus) };
    // a crash loop: one issue, one thread
    for (let i = 0; i < 300; i++) await send(gate, loop, { ...sync, event_id: hex(16) });
    await waitStored(mue, loop.id, 10).catch(() => 0);
    await sleep(8_000);
    const loopIssues = await mue.sql<{ id: string; thread_id: string | null }[]>`select id, thread_id from telemetry.error_issues where project_id = ${loop.id}`;
    out["crash_loop"] = { sent: 300, issues: loopIssues.length, threads: loopIssues.filter((i) => i.thread_id).length };
    // B10's corpus (the GlitchTip parity set) under v2 and pinned v1
    const corpus = loadCorpus();
    for (const c of corpus) {
      for (const p of [corpusV2, corpusV1]) {
        await fetch(`${gate.url}/api/${p.num}/envelope/`, { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}, sentry_client=mue-bench/1` }, body: c.envelope as BodyInit });
      }
    }
    await sleep(3_000);
    out["corpus"] = { events: corpus.length, v2_issues: await issueCount(mue, corpusV2.id), v1_issues: await issueCount(mue, corpusV1.id) };
    // a v1 issue keeps its events after the project moves to v2
    const plainEv = baseEvent({ exception: { values: [{ type: "TypeError", value: "upgrade", stacktrace: { frames: ["a", "b", "c", "d", "e", "f"].map((f) => ({ filename: `src/${f}.ts`, function: f, in_app: true })) } }] } });
    await send(gate, upgrade, plainEv);
    await waitStored(mue, upgrade.id, 1).catch(() => 0);
    await mue.apply({ "telemetry/b21up.yaml": HUGE });
    await sleep(1_000);
    for (let i = 0; i < 5; i++) await send(gate, upgrade, { ...plainEv, event_id: hex(16) });
    await waitStored(mue, upgrade.id, 6).catch(() => 0);
    const up = await mue.sql<{ grouping_version: number; events: string }[]>`select grouping_version, events from telemetry.error_issues where project_id = ${upgrade.id}`;
    out["v1_continuity"] = { issues: up.map((r) => ({ v: r.grouping_version, events: Number(r.events) })), splits: up.length - 1 };
    // a late upload: events before the map, then the upload, then events
    const otherFx = await fixtureBuild(join(k.RUN, "b21late-other"), "b21-other");
    cli(mue, ["telemetry", "sourcemaps", "upload", otherFx.out, "--project", "b21late", "--release", "o"]);
    for (let i = 0; i < 3; i++) await send(gate, late, { ...sync, event_id: hex(16) });
    await waitStored(mue, late.id, 3).catch(() => 0);
    cli(mue, ["telemetry", "sourcemaps", "upload", fxA.out, "--project", "b21late", "--release", "r1"]);
    for (let i = 0; i < 3; i++) await send(gate, late, { ...sync, event_id: hex(16) });
    await waitStored(mue, late.id, 6).catch(() => 0);
    out["late_upload"] = { issues: await issueCount(mue, late.id), splits: (await issueCount(mue, late.id)) - 1, statuses: (await mue.sql<{ s: string; n: string }[]>`select sym_status as s, count(*)::text as n from telemetry.error_events where project_id = ${late.id} group by 1`).map((r) => `${r.s}:${r.n}`) };
    await gate.stop();
    await mue.stop();
    const s = out["sync_await_releases"] as Rec;
    const cl = out["crash_loop"] as Rec;
    const pass = s["v2_issues"] === 1 && cl["issues"] === 1 && cl["threads"] === 1 && (out["v1_continuity"] as Rec)["splits"] === 0;
    return { status: pass ? "pass" : "fail", ...out };
  }

  // ---- B22 the agent-diagnosis experiment ----------------------------------------------------------------------------

  async function b22(): Promise<Rec> {
    if (!Bun.which("claude")) return { status: "skip", reason: "claude is not on PATH (B22 is a recorded skip, not a pass)" };
    const all = listBugs();
    const bugs = scale.b22Bugs ? all.filter((b) => (scale.b22Bugs as readonly string[]).includes(b.id)) : all;
    const work = join(k.TMP, "p3-b22-work");
    mkdirSync(work, { recursive: true });
    const problems = await corpusProblems(bugs, work);
    if (problems.length) return { status: "fail", reason: `the corpus is not sound: ${problems.join("; ")}` };
    const mue = await k.startMue();
    await mue.apply(issuesChannelFiles("eng/diag", "diag", "ch_teldiag", "bench"));
    const gc = await mue.gateNew();
    const projects = await prepareProjects(mue, bugs, "eng/diag");
    const gate = await k.startGate(mue.url, gc);
    const cacheDir = join(k.TMP, `p3-b22-issues-${k.scaleName}`);
    let views;
    try {
      views = await buildIssues({ mue, gate, bugs, projects, work, cacheDir, log, cli: CLI });
    } finally {
      await gate.stop();
      await mue.stop();
    }
    const resultsFile = join(k.TMP, `p3-b22-runs-${k.scaleName}.json`);
    const results = await runAgents({ bugs, views, runs: scale.b22Runs, seed: 22, concurrency: 3, work, resultsFile, log });
    const a = analyse(results, bugs);
    const ok = results.length === bugs.length * 3 * scale.b22Runs && results.filter((r) => r.error).length < results.length;
    return { status: ok ? "pass" : "fail", bugs: bugs.map((b) => b.id), runs_per_cell: scale.b22Runs, runs: results.length, results_file: resultsFile, views_dir: cacheDir, sym_statuses: views.map((v) => `${v.bug}:${v.sym_status}`), ...a, results };
  }

  return { b18, b19, b20, b21, b22 };
}
