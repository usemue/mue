#!/usr/bin/env bun
// The shared telemetry benchmark (plan "Shared benchmark" B1–B10; P2 and P3 add sections and never change these).
//
//   TMPDIR=/var/tmp/... bun scripts/telemetry-bench.ts --section <B1..B22[,…]|all> --out <file.json> [--scale smoke|full] [--core <n>]
//
// P2's sections B11–B17 live in scripts/telemetry-bench-p2.ts and get this file's helpers as a `Kit`; P3's B18–B22 in
// scripts/telemetry-bench-p3.ts, the same way.
//
// `full` is the plan's numbers (B4 60 s × 32 connections, the gate pinned to one core with `taskset -c`; B5 10k events a
// minute for 10 minutes; B9 the full `bun run check` and the e2e scenarios 3×); `smoke` runs every section in
// seconds (CI, and the builder's own proof). Every section starts what it needs and stops it: a throwaway Mue server
// (`bun src/server/main.ts dev`, its own MUE_HOME, Postgres port and HTTP port under $TMPDIR), projects, keys and a gate
// registered through the API, the Bun gate (`src/gate/gate-main.ts`) as a child, in-process gates where a test-only
// option is needed (`scrub: false`, `onForward`: never an environment variable), GlitchTip in docker for B10. Seeds are
// fixed (the corpus, test/fixtures/telemetry/corpus/, from scripts/telemetry-corpus.ts; the seeded-secret corpus).
// The output is one JSON document: `{ scale, started, sections: [{ section, status: pass|fail|skip, reason?, … }] }`.
// A missing toolchain, image or browser is a recorded skip with its reason, never a pass.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createGate, type Gate } from "../src/gate/gate.ts";
import { connect, type Sql } from "../src/server/db.ts";
import { mueScrub } from "../src/sdk/mue-scrub.ts";
import { parseDsn } from "../src/telemetry/envelope.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";
import { hexId } from "../src/telemetry/normalize.ts";
import { GATE_CONFIG_PATH, INGEST_PATH, type GateConfig } from "../src/telemetry/protocol.ts";
import { scrubber } from "../src/telemetry/scrub.ts";
import { newSecret } from "../src/telemetry/sign.ts";
import { sentrySinkMock } from "../test/sentry-sink-mock.ts";
import { CHROMIUM, corpusEvent, DRIVER_NAMES, FIXTURES, httpWrapper, issuesChannelFiles, mueClient, runDriver, runProcess, SCRUB_CORPUS, type DriverResult } from "../test/telemetry-mock.ts";
import { p2Sections } from "./telemetry-bench-p2.ts";
import { p3Sections } from "./telemetry-bench-p3.ts";
import { loadCorpus } from "./telemetry-corpus.ts";

const APP = join(import.meta.dir, "..");
const SECTIONS = ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "B10", "B11", "B12", "B13", "B14", "B15", "B16", "B17", "B18", "B19", "B20", "B21", "B22"] as const;
type Section = (typeof SECTIONS)[number];

// ---- arguments and scale ------------------------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sectionArg = (arg("section") ?? "all").toUpperCase();
const outFile = arg("out");
const scaleName = (arg("scale") ?? "smoke") as "smoke" | "full";
if (!outFile || !["smoke", "full"].includes(scaleName) || (sectionArg !== "ALL" && !sectionArg.split(",").every((x) => SECTIONS.includes(x as Section)))) {
  console.error("usage: bun scripts/telemetry-bench.ts --section <B1..B22[,…]|all> --out <file.json> [--scale smoke|full] [--core <n>]");
  process.exit(2);
}
const SCALES = {
  smoke: { b4Seconds: 3, conns: 32, b5Rate: 6_000, b5Seconds: 10, b10Seconds: 3, e2eRuns: 1, fullCheck: false, microN: 200 },
  full: { b4Seconds: 60, conns: 32, b5Rate: 10_000, b5Seconds: 600, b10Seconds: 60, e2eRuns: 3, fullCheck: true, microN: 2_000 },
} as const;
const scale = SCALES[scaleName];
const CORE = Number(arg("core") ?? availableParallelism() - 1);

const TMP = process.env["TMPDIR"];
if (!TMP || TMP.startsWith("/tmp")) {
  console.error("set TMPDIR to a directory outside /tmp (the tmpfs is small)");
  process.exit(2);
}
mkdirSync(TMP, { recursive: true });
const RUN = mkdtempSync(join(TMP, "telemetry-bench-"));
/** Toolchain caches and downloads (Go modules, cargo, uv, the sentry-java jar) live across runs. */
const CACHE = join(TMP, "telemetry-bench-cache");
mkdirSync(CACHE, { recursive: true });

// ---- cleanup: every server, gate, container and child is stopped, whatever happens ------------------------------------

const cleanups: (() => unknown)[] = [];
const atExit = (f: () => unknown) => cleanups.push(f);
async function cleanup() {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch (e) {
      console.error("cleanup:", (e as Error).message);
    }
  }
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => void cleanup().finally(() => process.exit(130)));
}

const log = (...a: unknown[]) => console.error(`[bench ${new Date().toISOString().slice(11, 19)}]`, ...a);
const sleep = (ms: number) => Bun.sleep(ms);

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const p = s.port!;
  await s.stop(true);
  return p;
}

async function waitFor<T>(what: string, f: () => Promise<T | null | undefined | false>, timeoutMs = 30_000, everyMs = 200): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await f().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

const quantile = (xs: number[], q: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]! * 100) / 100;
};
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** CPU seconds a process has used (`/proc/<pid>/stat` utime + stime, in clock ticks of 1/100 s). */
function cpuSeconds(pid: number): number | null {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = f.slice(f.lastIndexOf(")") + 2).split(" ");
    return (Number(rest[11]) + Number(rest[12])) / 100;
  } catch {
    return null;
  }
}

async function readLog(path: string, re: RegExp, timeoutMs: number, proc: { exitCode: number | null }): Promise<RegExpExecArray> {
  return waitFor(`${re} in ${path}`, async () => {
    if (proc.exitCode !== null) throw new Error(`exited ${proc.exitCode}: ${existsSync(path) ? readFileSync(path, "utf8").slice(-800) : ""}`);
    return existsSync(path) ? re.exec(readFileSync(path, "utf8")) : null;
  }, timeoutMs, 100).catch((e) => {
    throw new Error(`${(e as Error).message}; log: ${existsSync(path) ? readFileSync(path, "utf8").slice(-800) : "(none)"}`);
  });
}

// ---- a throwaway Mue server --------------------------------------------------------------------------------------------

interface Mue {
  url: string;
  token: string;
  sql: Sql;
  pid: number;
  api(method: string, path: string, body?: unknown, token?: string): Promise<any>;
  apply(files: Record<string, string | null>): Promise<void>;
  gateNew(): Promise<{ id: string; secret: string }>;
  /** `mue telemetry project-new` (+ a policy file merged after, when given). */
  project(slug: string, o?: { channel?: string; policy?: string; gateHost?: string }): Promise<{ num: number; key: string; id: string }>;
  stop(): Promise<void>;
}

let mueSeq = 0;

async function startMue(extraEnv: Record<string, string> = {}, o: { preload?: string[] } = {}): Promise<Mue> {
  const home = join(RUN, `mue-${++mueSeq}`);
  mkdirSync(home, { recursive: true });
  if (o.preload?.length) {
    // P2 (B14): a cluster made the way src/server/pgcluster.ts makes it, with libraries preloaded; the server reuses it.
    const data = join(home, "pg/data");
    const init = Bun.spawnSync(["initdb", "-D", data, "-A", "trust", "-E", "UTF8", "--no-sync", "-U", process.env["USER"] ?? "postgres"], { stdout: "ignore", stderr: "pipe" });
    if (init.exitCode !== 0) throw new Error(`initdb: ${init.stderr.toString().slice(0, 300)}`);
    writeFileSync(join(data, "postgresql.conf"), `${readFileSync(join(data, "postgresql.conf"), "utf8")}\nshared_preload_libraries = '${o.preload.join(",")}'\n`);
  }
  const port = await freePort();
  const pgPort = 21000 + Math.floor(Math.random() * 20000);
  const url = `http://127.0.0.1:${port}`;
  const out = join(home, "server.log");
  const proc = Bun.spawn([process.execPath, "src/server/main.ts", "dev", "--owner", "bench", "--name", "Bench"], {
    cwd: APP, stdout: Bun.file(out), stderr: Bun.file(join(home, "server.err")),
    env: { ...process.env, TMPDIR: TMP!, MUE_HOME: home, MUE_PORT: String(port), MUE_PG_PORT: String(pgPort), MUE_PUBLIC_URL: url, MUE_HOST: "127.0.0.1", ...extraEnv },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, sleep(10_000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await sql?.end({ timeout: 2 }).catch(() => {});
    Bun.spawnSync(["pg_ctl", "-D", join(home, "pg/data"), "-m", "immediate", "-w", "stop"], { stdout: "ignore", stderr: "ignore" });
    rmSync(home, { recursive: true, force: true });
  };
  atExit(stop);
  let sql: Sql | undefined;
  const m = await readLog(out, /open (http\S+\/login\?t=(\S+))/, 120_000, proc);
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(url + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  };
  const { token } = await call("POST", "/v1/auth/exchange", { ticket: m[2] });
  sql = connect({ host: join(home, "pg/sock"), port: pgPort, database: "mue", max: 4 });
  const api = (method: string, path: string, body?: unknown, t = token) => call(method, path, body, t);
  const mue: Mue = {
    url, token, sql, pid: proc.pid, api, stop,
    async apply(files) {
      const d = await api("POST", "/v1/config/drafts", { files, title: "telemetry bench" });
      await api("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: d.version, diff_hash: d.diff_hash });
    },
    gateNew: async () => {
      const g = await api("POST", "/v1/telemetry/gates", { all_projects: true });
      return { id: g.id, secret: g.secret };
    },
    async project(slug, o = {}) {
      const r = await api("POST", "/v1/telemetry/projects", { slug, ...(o.channel ? { channel: o.channel } : {}), gate_host: o.gateHost ?? "127.0.0.1:1" });
      if (o.policy !== undefined) await mue.apply({ [`telemetry/${slug}.yaml`]: `${o.channel ? `issues_channel: ${o.channel}\n` : ""}${o.policy}` });
      return { num: r.project.num, key: r.key.public_key, id: r.project.id };
    },
  };
  return mue;
}

const dsnOf = (p: { num: number; key: string }, host: string) => `http://${p.key}@${host}/${p.num}`;

// ---- the Bun gate (gate-main.ts) as a child, optionally pinned to one core ---------------------------------------------

interface GateChild {
  url: string;
  host: string;
  pid: number;
  pinned: number | null;
  cpu(): number | null;
  stop(): Promise<void>;
}

let gateSeq = 0;

async function startGate(upstream: string, creds: { id: string; secret: string }, o: { pin?: boolean; forward?: string } = {}): Promise<GateChild> {
  const port = await freePort();
  const out = join(RUN, `gate-${++gateSeq}.log`);
  const pin = o.pin && Bun.which("taskset") ? CORE : null;
  const cmd = [...(pin !== null ? ["taskset", "-c", String(pin)] : []), process.execPath, "src/gate/gate-main.ts"];
  const proc = Bun.spawn(cmd, {
    cwd: APP, stdout: Bun.file(out), stderr: Bun.file(`${out}.err`),
    env: { PATH: process.env["PATH"] ?? "", MUE_GATE_UPSTREAM: upstream, MUE_GATE_ID: creds.id, MUE_GATE_SECRET: creds.secret, MUE_GATE_PORT: String(port), ...(o.forward ? { MUE_GATE_FORWARD: o.forward } : {}) },
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, sleep(15_000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  };
  atExit(stop);
  await readLog(out, /mue-gate listening/, 20_000, proc);
  return { url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}`, pid: proc.pid, pinned: pin, cpu: () => cpuSeconds(proc.pid), stop };
}

/** The fake Mue (test/mue-ingest-mock.ts) in its own process, so B4a measures the gate, not the load generator's host. */
async function startMueMock(creds: { id: string; secret: string }, config: GateConfig): Promise<{ url: string; stop(): Promise<void> }> {
  const port = await freePort();
  const script = join(RUN, `mue-mock-${port}.ts`);
  writeFileSync(script, `import { mueIngestMock } from ${JSON.stringify(join(APP, "test/mue-ingest-mock.ts"))};
const m = mueIngestMock({ gateId: ${JSON.stringify(creds.id)}, secret: ${JSON.stringify(creds.secret)}, config: ${JSON.stringify(config)} });
Bun.serve({ port: ${port}, hostname: "127.0.0.1", fetch: (r) => m.fetch(r) });
// Keep memory flat over a long run: the mock records batches for tests; the bench only needs answers.
setInterval(() => { m.batches.length = 0; m.requests.length = 0; }, 1000);
console.log("mock ready");
`);
  const out = join(RUN, `mue-mock-${port}.log`);
  const proc = Bun.spawn([process.execPath, script], { cwd: APP, stdout: Bun.file(out), stderr: Bun.file(`${out}.err`) });
  const stop = async () => {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, sleep(5_000)]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
  };
  atExit(stop);
  await readLog(out, /mock ready/, 20_000, proc);
  return { url: `http://127.0.0.1:${port}`, stop };
}

// ---- the load generator (B4, B10) --------------------------------------------------------------------------------------

interface Load { seconds: number; requests: number; ok: number; events_per_s: number; p50_ms: number | null; p99_ms: number | null; statuses: Record<string, number> }

async function load(target: (i: number) => { url: string; init: RequestInit }, conns: number, seconds: number): Promise<Load> {
  const lat: number[] = [];
  const statuses: Record<string, number> = {};
  let ok = 0;
  let n = 0;
  const t0 = performance.now();
  const end = t0 + seconds * 1000;
  await Promise.all(Array.from({ length: conns }, async () => {
    while (performance.now() < end) {
      const { url, init } = target(n++);
      const s = performance.now();
      let status = "error";
      try {
        const res = await fetch(url, init);
        await res.arrayBuffer();
        status = String(res.status);
        if (res.ok) ok++;
      } catch {
        // counted as "error"
      }
      lat.push(performance.now() - s);
      statuses[status] = (statuses[status] ?? 0) + 1;
    }
  }));
  const wall = (performance.now() - t0) / 1000;
  return { seconds: round(wall), requests: lat.length, ok, events_per_s: round(ok / wall, 1), p50_ms: quantile(lat, 0.5), p99_ms: quantile(lat, 0.99), statuses };
}

const corpus = loadCorpus();
/** One corpus envelope per request, round robin. */
function corpusTarget(base: string, p: { num: number; key: string }) {
  return (i: number) => {
    const c = corpus[i % corpus.length]!;
    return { url: `${base}/api/${p.num}/envelope/`, init: { method: "POST", headers: { "content-type": "application/x-sentry-envelope", "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${p.key}, sentry_client=mue-bench/1` }, body: c.envelope as BodyInit } };
  };
}

const HUGE_LIMITS = "gate_limits: { key: 1000000000, fingerprint: 1000000000 }\n";

// ---- shared checks against Mue's own tables (the bench's direct connection) -------------------------------------------

async function projectCounts(sql: Sql, projectId: string) {
  const [s] = await sql<{ stored: string }[]>`select count(*) stored from telemetry.error_events where project_id = ${projectId}`;
  const issues = await sql<{ id: string; type: string; events: string; thread_id: string | null }[]>`select id, type, events, thread_id from telemetry.error_issues where project_id = ${projectId} order by first_seen, id`;
  const drops = await sql<{ source: string; reason: string; count: string }[]>`select source, reason, sum(count) count from telemetry.ingest_drops where project_id = ${projectId} group by 1, 2 order by 1, 2`;
  return { stored: Number(s!.stored), issues, drops: drops.map((d) => ({ source: d.source, reason: d.reason, count: Number(d.count) })) };
}

const threadsFor = async (sql: Sql, issueId: string) => (await sql<{ id: string }[]>`select id from threads where title like ${`%${issueId}`}`).map((r) => r.id);

async function emitted(sql: Sql, timeoutMs = 30_000) {
  await waitFor("the emitter", async () => Number((await sql<{ n: string }[]>`select count(*) n from telemetry.error_issue_transitions where emitted_at is null and kind in ('new', 'regressed')`)[0]!.n) === 0, timeoutMs, 250);
}

// ---- B1 languages -----------------------------------------------------------------------------------------------------

async function b1(): Promise<Record<string, unknown>> {
  const mue = await startMue();
  const gate = await startGate(mue.url, await mue.gateNew());
  const p = await mue.project("b1", { gateHost: gate.host });
  const dsn = dsnOf(p, gate.host);
  const drivers: Record<string, unknown> = {};
  for (const name of DRIVER_NAMES) {
    const trace = hexId(16);
    const release = `b1-${name}@1`;
    const environment = `bench-${name}`;
    log(`B1 ${name}`);
    const r = await runDriver(name, { dsn, release, environment, trace, parent: hexId(8), message: `B1 known error from ${name}`, tmp: CACHE, timeoutMs: name === "rust" ? 20 * 60_000 : 300_000 });
    if (r.status !== "ok") {
      drivers[name] = r;
      continue;
    }
    try {
      const issue = await waitFor(`${name}'s issue`, async () => ((await mue.api("GET", "/v1/telemetry/issues?project=b1&limit=100")).issues as any[]).find((i) => i.last_release === release), 20_000);
      const [e] = (await mue.api("GET", `/v1/telemetry/issues/${issue.id}/events?limit=1`)).events as any[];
      const got = { release: e.release, environment: e.environment, trace_id: e.trace_id, sdk: e.sdk };
      const pass = got.release === release && got.environment === environment && got.trace_id === trace;
      drivers[name] = { status: pass ? "ok" : "fail", ...(pass ? {} : { reason: `got ${JSON.stringify(got)}` }), issue: issue.id, sdk: e.sdk, ms: round(r.ms, 0) };
    } catch (e) {
      drivers[name] = { status: "fail", reason: (e as Error).message, ms: round(r.ms, 0) };
    }
  }
  await gate.stop();
  await mue.stop();
  const list = (st: string) => Object.entries(drivers).filter(([, d]) => (d as { status: string }).status === st).map(([n]) => n);
  const byStatus = Object.fromEntries(["ok", "fail", "skip"].map((st) => [st, list(st)]));
  return { status: list("fail").length ? "fail" : "pass", pass_criterion: "an issue with the driver's release, environment and incoming trace_id", arms: { A: byStatus }, drivers };
}

// ---- B2 bytes ---------------------------------------------------------------------------------------------------------

/** Total and gzip bytes of a built web folder's JS and CSS. */
function webBytes(dir: string): { js: number; css: number; js_gzip: number; css_gzip: number } {
  const out = { js: 0, css: 0, js_gzip: 0, css_gzip: 0 };
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(js|css)$/.test(f)) {
        const b = readFileSync(p);
        const k = f.endsWith(".js") ? "js" : "css";
        out[k] += b.byteLength;
        out[`${k}_gzip`] += gzipSync(b, { level: 9 }).byteLength;
      }
    }
  };
  walk(dir);
  return out;
}

async function viteBuild(root: string, outDir: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const gitDir = Bun.spawnSync(["git", "rev-parse", "--absolute-git-dir"], { cwd: APP }).stdout.toString().trim();
  const vite = join(APP, "node_modules/vite/bin/vite.js");
  const r = await runProcess([process.execPath, vite, "build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"], { cwd: root, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: TMP!, GIT_DIR: gitDir }, timeoutMs: 300_000 });
  return r.code === 0 ? { ok: true } : { ok: false, reason: `vite build ${r.code}: ${r.stderr.slice(-400)}` };
}

async function b2(): Promise<Record<string, unknown>> {
  const r = await runProcess([process.execPath, "scripts/telemetry-bundle-size.ts"], { cwd: APP, env: { PATH: process.env["PATH"] ?? "", TMPDIR: TMP! }, timeoutMs: 120_000 });
  if (r.code !== 0) return { status: "fail", reason: r.stderr.slice(-400) };
  const sdk = JSON.parse(r.stdout) as { bundles: Record<string, { minified: number; gzip: number }> };
  // The Mue web bundle before (origin/main) and after (this worktree), both built into $TMPDIR (never dist/web here).
  let web: Record<string, unknown>;
  const main = join(RUN, "web-main");
  mkdirSync(main, { recursive: true });
  const arc = Bun.spawnSync(["sh", "-c", `git archive origin/main . | tar -x -C ${JSON.stringify(main)}`], { cwd: APP, stderr: "pipe" });
  if (arc.exitCode !== 0) web = { status: "skip", reason: `git archive origin/main: ${arc.stderr.toString().slice(0, 200)}` };
  else {
    Bun.spawnSync(["ln", "-s", join(APP, "node_modules"), join(main, "node_modules")]);
    const before = await viteBuild(main, join(RUN, "web-before"));
    const after = await viteBuild(APP, join(RUN, "web-after"));
    web = before.ok && after.ok
      ? { before: webBytes(join(RUN, "web-before")), after: webBytes(join(RUN, "web-after")) }
      : { status: "skip", reason: [before, after].map((x) => (x.ok ? "" : x.reason)).join(" ").trim() };
  }
  const b = sdk.bundles;
  return {
    status: "pass", unit: "bytes", bundles: b, web,
    scrubber_cost_gzip: b["mue-telemetry"] && b["mue-telemetry-no-scrubber"] ? b["mue-telemetry"].gzip - b["mue-telemetry-no-scrubber"].gzip : null,
  };
}

// ---- B3 lines of code -------------------------------------------------------------------------------------------------

/**
 * B3's classification, by path under apps/mue (the rest of the repo is out of scope):
 * - class: `docs` (docs/ or *.md), `test` (test/ or scripts/), `prod` (src/), `other` (package.json, seed, …);
 *   `generated` (lockfiles: bun.lock, Cargo.lock, go.sum; the corpus test/fixtures/telemetry/corpus/) is counted apart.
 * - arm: `B` only: what exists for the lite wire alone (src/sdk/telemetry-lite.ts, src/telemetry/lite.ts and
 *   lite-to-envelope.ts, the translator that only arm B's dual-forward needs). `A` only: what exists for the envelope wire
 *   and the official Sentry SDKs alone (src/sdk/telemetry.ts; mueScrub for third-party SDKs: src/sdk/mue-scrub.ts,
 *   mue_scrub.py and its test; the official-SDK drivers: sentry-bun-driver.ts, drivers/{bun,python,java,go,rust}).
 *   Everything else is `shared`: envelope.ts stays shared (the gate's dual-forward serialises envelopes for both arms),
 *   as do the gate, normaliser, scrubber, fingerprint, server, CLI, web, tests of both and this harness.
 */
function classify(path: string): { cls: "prod" | "test" | "docs" | "other" | "generated"; arm: "shared" | "A" | "B" } {
  const p = path.replace(/^apps\/mue\//, "");
  const generated = /(^|\/)(bun\.lock|Cargo\.lock|go\.sum)$/.test(p) || p.startsWith("test/fixtures/telemetry/corpus/");
  const cls = generated ? "generated" : p.startsWith("docs/") || p.endsWith(".md") ? "docs" : p.startsWith("test/") || p.startsWith("scripts/") ? "test" : p.startsWith("src/") ? "prod" : "other";
  const B = ["src/sdk/telemetry-lite.ts", "src/telemetry/lite.ts", "src/telemetry/lite-to-envelope.ts"];
  const A = ["src/sdk/telemetry.ts", "src/sdk/mue-scrub.ts", "test/fixtures/telemetry/mue_scrub.py", "test/fixtures/telemetry/test_mue_scrub.py", "test/fixtures/telemetry/sentry-bun-driver.ts"];
  const arm = B.includes(p) ? "B" : A.includes(p) || /^test\/fixtures\/telemetry\/drivers\/(bun|python|java|go|rust)\//.test(p) ? "A" : "shared";
  return { cls, arm };
}

async function b3(): Promise<Record<string, unknown>> {
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: APP, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
  };
  const base = git(["merge-base", "origin/main", "HEAD"]).trim();
  const added = new Map<string, number>();
  let file = "";
  for (const line of git(["diff", base, "-U0", "--no-color", "--no-ext-diff", "--", "."]).split("\n")) {
    if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
    else if (line.startsWith("+") && !line.startsWith("+++") && line.slice(1).trim()) added.set(file, (added.get(file) ?? 0) + 1);
  }
  const root = git(["rev-parse", "--show-toplevel"]).trim();
  for (const f of git(["ls-files", "--others", "--exclude-standard", "--full-name", "--", "."]).split("\n").filter(Boolean)) {
    const text = readFileSync(join(root, f), "utf8");
    added.set(f, text.split("\n").filter((l) => l.trim()).length);
  }
  const by: Record<string, Record<string, number>> = {};
  const files: { path: string; lines: number; cls: string; arm: string }[] = [];
  for (const [path, n] of added) {
    const { cls, arm } = classify(path);
    files.push({ path: path.replace(/^apps\/mue\//, ""), lines: n, cls, arm });
    by[cls] ??= {};
    by[cls][arm] = (by[cls][arm] ?? 0) + n;
  }
  const sum = (cls: string) => Object.values(by[cls] ?? {}).reduce((a, b) => a + b, 0);
  const counted = ["prod", "test", "docs", "other"];
  const arms = Object.fromEntries(["shared", "A", "B"].map((a) => [a, counted.reduce((n, c) => n + (by[c]?.[a] ?? 0), 0)]));
  // Tables: `create table` in the migrations this branch adds (partitions count once: `partition of` is not a table).
  const migrations = files.filter((f) => /^src\/server\/migrations\/.*\.sql$/.test(f.path) || /migrations?\/.*\.sql$/.test(f.path));
  let tables = 0;
  for (const m of migrations) tables += (readFileSync(join(APP, m.path), "utf8").match(/create table (?!.*partition of)/gi) ?? []).length;
  return {
    status: "pass", base, unit: "non-blank added lines",
    totals: { prod: sum("prod"), test: sum("test"), docs: sum("docs"), other: sum("other"), total: counted.reduce((n, c) => n + sum(c), 0), generated: sum("generated") },
    by_class_and_arm: by, by_arm: arms, tables, migrations: migrations.map((m) => m.path),
    files: files.sort((a, b) => b.lines - a.lines),
    p2: p2.b3p2(git, classify),
    p4: b3p4(git, classify),
  };
}

/** P3's head: P4's lines are counted against it. */
const P3_HEAD = "9de0240374fa110103fec30e0134d774edb6149e";

/**
 * B3's P4 split: P4 is mostly a cut, so it counts **net** lines (added − removed, `git diff --numstat`) by class, per
 * P4 commit (named by its subject's `step N` / `CN`) and cumulatively vs P3's head. Generated files apart, as in B3.
 */
function b3p4(git: (args: string[]) => string, classify: (path: string) => { cls: string }): Record<string, unknown> {
  const net = (range: string[]) => {
    const by: Record<string, { added: number; removed: number; net: number }> = {};
    for (const line of git(["diff", "--numstat", "--no-renames", ...range, "--", "."]).split("\n").filter(Boolean)) {
      const [a, d, path] = line.split("\t");
      if (a === "-" || !path) continue;
      const c = (by[classify(path).cls] ??= { added: 0, removed: 0, net: 0 });
      c.added += Number(a);
      c.removed += Number(d);
      c.net = c.added - c.removed;
    }
    return by;
  };
  const steps = git(["log", "--reverse", "--format=%H %s", `${P3_HEAD}..HEAD`, "--", "."]).split("\n").filter(Boolean).map((l) => {
    const [sha, ...rest] = l.split(" ");
    const subject = rest.join(" ");
    return { sha: sha!.slice(0, 9), step: /telemetry P4 (step \d+|C\d)/.exec(subject)?.[1] ?? "other", subject, by_class: net([`${sha}^`, sha!]) };
  });
  return { base: P3_HEAD, unit: "net lines (added − removed)", per_commit: steps, cumulative_vs_p3: net([P3_HEAD, "HEAD"]) };
}

// ---- B4 throughput ----------------------------------------------------------------------------------------------------

async function b4(): Promise<Record<string, unknown>> {
  const runs: Record<string, unknown> = {};
  const one = async (gate: GateChild, p: { num: number; key: string }) => {
    const c0 = gate.cpu() ?? 0;
    const l = await load(corpusTarget(gate.url, p), scale.conns, scale.b4Seconds);
    const cpu = (gate.cpu() ?? 0) - c0;
    return { ...l, gate_cpu_s: round(cpu), gate_cpu_util: round(cpu / l.seconds), events_per_cpu_s: round(l.ok / cpu, 1), pinned_core: gate.pinned };
  };
  // (a) the gate alone against the fake Mue, in its own process
  const creds = { id: "tg_bench", secret: newSecret() };
  const K = "b4".repeat(16);
  const cfg: GateConfig = { version: "b4", projects: [{ num: 1, slug: "b4", keys: [{ public_key: K, allowed_origins: [], environment: null }], allowed_origins: [], gate_limits: { key: 1e9, fingerprint: 1e9, analytics: 1e9 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed", user_salt: "b4" }] };
  const mock = await startMueMock(creds, cfg);
  const gateA = await startGate(mock.url, creds, { pin: true });
  log("B4a");
  runs["a_gate_alone_A"] = await one(gateA, { num: 1, key: K });
  await gateA.stop();
  await mock.stop();
  // (b) gate + Mue end to end
  const mue = await startMue();
  const gc = await mue.gateNew();
  const gate = await startGate(mue.url, gc, { pin: true });
  const p = await mue.project("b4a", { policy: HUGE_LIMITS });
  log("B4b");
  const r = await one(gate, p);
  await gate.stop();
  const c = await projectCounts(mue.sql, p.id);
  runs["b_end_to_end_A"] = { ...r, mue: { accepted_events: c.issues.reduce((n, i) => n + Number(i.events), 0), stored: c.stored, issues: c.issues.length, drops: c.drops } };
  await mue.stop();
  const ok = Object.values(runs).every((r) => (r as Load).ok > 0);
  return { status: ok ? "pass" : "fail", conns: scale.conns, seconds_each: scale.b4Seconds, events_per_request: 1, runs };
}

// ---- B5 crash loop ----------------------------------------------------------------------------------------------------

/** p99 of a cheap work-pool route (`GET /v1/me`) while `during` runs: what a crash loop costs everyone else. */
async function probe<T>(mue: Mue, during: Promise<T>): Promise<{ result: T; p50_ms: number | null; p99_ms: number | null; samples: number }> {
  const lat: number[] = [];
  let done = false;
  const loop = (async () => {
    while (!done) {
      const t = performance.now();
      await mue.api("GET", "/v1/me").catch(() => {});
      lat.push(performance.now() - t);
      await sleep(200);
    }
  })();
  const result = await during.finally(() => void (done = true));
  await loop;
  return { result, p50_ms: quantile(lat, 0.5), p99_ms: quantile(lat, 0.99), samples: lat.length };
}

async function crashLoop(dsn: string): Promise<{ sent: number; noise: Record<string, number> }> {
  const r = await runProcess([process.execPath, join(FIXTURES, "drivers/bun/driver.ts")], {
    cwd: APP, timeoutMs: (scale.b5Seconds + 120) * 1000,
    env: { PATH: process.env["PATH"] ?? "", DSN: dsn, RELEASE: "b5@1", ENVIRONMENT: "bench", MODE: "loop", RATE: String(scale.b5Rate), SECONDS: String(scale.b5Seconds) },
  });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  if (r.code !== 0) throw new Error(`@sentry/bun loop exited ${r.code}: ${r.stderr.slice(-400)}`);
  return JSON.parse(line) as { sent: number; noise: Record<string, number> };
}

async function b5(): Promise<Record<string, unknown>> {
  const mue = await startMue();
  await mue.apply(issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs", "bench"));
  const { ticket } = await mue.api("POST", "/v1/auth/tickets", { purpose: "host", handle: "triage" });
  const wrapper = await httpWrapper(mue.url, ticket);
  const gc = await mue.gateNew();
  const arms: Record<string, unknown> = {};
  let pass = true;
  const p = await mue.project("b5a", { channel: "eng/bugs" });
  const gate = await startGate(mue.url, gc);
  const idle = await probe(mue, sleep(2_000));
  const c0 = gate.cpu() ?? 0;
  const t0 = performance.now();
  log(`B5: ${scale.b5Rate}/min for ${scale.b5Seconds} s`);
  const run = await probe(mue, crashLoop(dsnOf(p, gate.host)));
  const wall = (performance.now() - t0) / 1000;
  const cpu = (gate.cpu() ?? 0) - c0;
  await gate.stop();
  await emitted(mue.sql);
  const offersBefore = wrapper.offers.length;
  await wrapper.poll();
  const c = await projectCounts(mue.sql, p.id);
  const threads: Record<string, string[]> = {};
  for (const i of c.issues) threads[i.id] = await threadsFor(mue.sql, i.id);
  // Only offers of this arm's own threads count: the wrapper is shared, and at full scale an earlier arm's unconfirmed
  // offers lapse (`OFFER`, 2 min) and are offered again during this arm (P2 step 0).
  const own = new Set(Object.values(threads).flat());
  const offers = wrapper.offers.slice(offersBefore).filter((id) => own.has(id));
  const loop = c.issues.filter((i) => i.type === "TypeError");
  const noiseKinds = Object.keys(run.result.noise);
  const noise = c.issues.filter((i) => /^Noise\dError$/.test(i.type));
  const totalThreads = Object.values(threads).reduce((n, t) => n + t.length, 0);
  const dropTotal = (src?: string) => c.drops.filter((d) => !src || d.source === src).reduce((n, d) => n + d.count, 0);
  const accepted = c.issues.reduce((n, i) => n + Number(i.events), 0);
  const perMinute = await mue.sql<{ issue_id: string; m: Date; n: string }[]>`
    select issue_id, date_trunc('minute', received_at) m, count(*) n from telemetry.error_events where project_id = ${p.id} group by 1, 2`;
  const maxPerMinute = Math.max(0, ...perMinute.map((r) => Number(r.n)));
  const checks = {
    loop_one_issue: loop.length === 1,
    loop_one_thread: loop.length === 1 && threads[loop[0]!.id]!.length === 1,
    noise_five_issues_one_thread_each: noise.length === noiseKinds.length && noiseKinds.length === 5 && noise.every((i) => threads[i.id]!.length === 1),
    offers_equal_threads: offers.length === totalThreads && new Set(offers).size === offers.length,
    drops_reconcile: run.result.sent - c.stored === dropTotal(),
    stored_within_cap: maxPerMinute <= 10,
  };
  // At smoke scale each noise group sends 2 events, which the SDKs' back-off after the gate's per-key 429 (1 s windows
  // at 600/min) can drop entirely (counted as client reports); at full scale each sends 120. So the noise check gates
  // only at full scale; at smoke it is recorded.
  const { noise_five_issues_one_thread_each: noiseOk, ...structural } = checks;
  if (!Object.values(structural).every(Boolean) || (scaleName === "full" && !noiseOk)) pass = false;
  arms["A"] = {
    sdk: "@sentry/bun", sent: run.result.sent, noise_sent: run.result.noise, seconds: round(wall), checks,
    issues: c.issues.map((i) => ({ type: i.type, events: Number(i.events), threads: threads[i.id]!.length })), threads: totalThreads, offers: offers.length,
    stored: c.stored, accepted_by_mue: accepted, counted_only: accepted - c.stored,
    drops: { gate: dropTotal("gate"), client_report: dropTotal("client_report"), mue: dropTotal("mue"), rows: c.drops },
    reconcile: { sent_minus_stored: run.result.sent - c.stored, all_drops: dropTotal(), gaps: run.result.sent - c.stored - dropTotal() },
    max_stored_per_issue_minute: maxPerMinute,
    work_pool_probe: { idle_p99_ms: idle.p99_ms, loop_p50_ms: run.p50_ms, loop_p99_ms: run.p99_ms, samples: run.samples, method: "GET /v1/me every 200 ms" },
    gate_cpu_s: round(cpu), gate_cpu_util: round(cpu / wall),
  };
  await mue.stop();
  return {
    status: pass ? "pass" : "fail", rate_per_min: scale.b5Rate, seconds: scale.b5Seconds, store_per_minute: 10,
    ...(scaleName === "smoke" ? { smoke_note: "noise_five_issues_one_thread_each is recorded, not gating, at smoke scale (2 events per noise group)" } : {}),
    offers_method: "a fake wrapper (host ticket → host.enrol → host.hello → host.offer, wait_ms 0) of the issues channel's agent, polled after the loop; only offers of the arm's own threads count",
    reconcile_method: "sent − stored = Σ ingest_drops (gate rows hold the gate's 429 refusals, mue rows the store cap = counted-only, client_report the SDKs' own); each counted once",
    arms,
  };
}

// ---- B6 trace -----------------------------------------------------------------------------------------------------------

/** Whether Mue's self-instrumentation (D13) is wired: server, CLI and web read MUE_TELEMETRY_DSN / the bootstrap DSN. */
function d13(): { server: boolean; cli: boolean; web: boolean } {
  const has = (p: string, re: RegExp) => existsSync(join(APP, p)) && re.test(readFileSync(join(APP, p), "utf8"));
  const webFiles = readdirSync(join(APP, "src/web")).filter((f) => /\.(ts|tsx)$/.test(f));
  return {
    server: has("src/server/main.ts", /MUE_TELEMETRY_DSN/),
    cli: has("src/cli/client.ts", /MUE_TELEMETRY_DSN/) || has("src/cli/main.ts", /MUE_TELEMETRY_DSN/),
    web: webFiles.some((f) => /telemetry_dsn|telemetryDsn|sdk\/telemetry/.test(readFileSync(join(APP, "src/web", f), "utf8"))),
  };
}

async function b6(): Promise<Record<string, unknown>> {
  const mue = await startMue();
  const gate = await startGate(mue.url, await mue.gateNew());
  const p = await mue.project("b6", { gateHost: gate.host });
  const dsn = dsnOf(p, gate.host);
  // The chain with Mue's SDK on every surface: a Chromium page (@mue/telemetry) reports and calls a server, which
  // continues the trace (from the header the variant leaves it), reports, and runs a CLI child (sdk-child.ts) that
  // continues it from TRACEPARENT / SENTRY_TRACE / SENTRY_BAGGAGE and reports.
  const chains: Record<string, unknown> = {};
  const wired = d13();
  const closedUrl = `http://127.0.0.1:${await freePort()}`;
  for (const variant of ["both", "traceparent", "sentry-trace"] as const) {
    const server = mueClient({ dsn, release: "b6-server@1", environment: "bench" });
    const http = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "traceparent, sentry-trace, baggage" };
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        const st = server.continueTrace((n) => (variant === "both" || n === variant || n === "baggage" ? req.headers.get(n) : null));
        server.captureException(new Error("b6 server failed"), { trace: st });
        await server.flush(5_000);
        const child = await runProcess([process.execPath, join(FIXTURES, "sdk-child.ts"), dsn, "capture"], { cwd: APP, env: { PATH: process.env["PATH"] ?? "", ...server.childEnv(st) }, timeoutMs: 30_000 });
        // The real `mue` CLI (D13) as a second child: MUE_TELEMETRY_DSN on, its server unreachable, so it fails unhandled
        // and reports that in the trace it continued from TRACEPARENT / SENTRY_TRACE.
        let cli: number | null = null;
        if (wired.cli) {
          const home = mkdtempSync(join(RUN, "cli-home-"));
          cli = (await runProcess([process.execPath, join(APP, "src/cli/main.ts"), "whoami"], {
            cwd: home, timeoutMs: 30_000,
            env: { PATH: process.env["PATH"] ?? "", HOME: home, TMPDIR: TMP!, MUE_CONFIG_DIR: home, MUE_SERVER: closedUrl, MUE_TOKEN: "bench", MUE_TELEMETRY_DSN: dsn, MUE_ENV: "bench", ...server.childEnv(st) },
          })).code;
        }
        return Response.json({ trace: st.traceId, child: child.code, cli }, { headers: cors });
      },
    });
    const trace = hexId(16);
    const r = await runDriver("browser-mue", { dsn, release: "b6-web@1", environment: "bench", trace, parent: hexId(8), message: "b6 browser failed", callUrl: `http://127.0.0.1:${http.port}/`, tmp: CACHE });
    void http.stop(true);
    if (r.status !== "ok") {
      chains[variant] = r;
      continue;
    }
    const want = ["b6-web@1", "b6-server@1", "child@1"];
    const n = wired.cli ? 4 : 3;
    const events = await waitFor(`${n} events in the trace`, async () => {
      const ev = (await mue.api("GET", `/v1/telemetry/traces/${trace}`)).events as any[];
      return ev.length >= n ? ev : null;
    }, 20_000).catch(async () => (await mue.api("GET", `/v1/telemetry/traces/${trace}`)).events as any[]);
    const got = events.map((e) => e.release);
    const sdkChain = JSON.stringify(got.slice(0, 3)) === JSON.stringify(want);
    // The real CLI's event: the last in the trace, environment `bench`, unhandled.
    const cliEvent = wired.cli ? events.slice(3).find((e) => e.environment === "bench" && e.payload?.exception?.values?.at(-1)?.mechanism?.handled === false) : undefined;
    chains[variant] = {
      status: sdkChain ? "ok" : "fail", trace, releases: got, sdks: events.map((e) => e.sdk), server_continued: (r.out["called"] as { trace?: string } | undefined)?.trace === trace,
      real_cli: wired.cli ? (cliEvent ? { status: "ok", release: cliEvent.release, parent_span_id: cliEvent.parent_span_id } : { status: "fail", events: got.length }) : "needs D13 (CLI)",
    };
  }
  // Which official SDKs continue an incoming trace handed as `traceparent` only, or `sentry-trace` only (an
  // unverified fact in the explore report; recorded, not judged).
  const continues: Record<string, Record<string, unknown>> = {};
  for (const name of ["browser-sentry", "bun", "python", "java", "go", "rust", "mue"] as const) {
    continues[name] = {};
    for (const header of ["traceparent", "sentry-trace"] as const) {
      const trace = hexId(16);
      const release = `b6-${name}-${header}@1`;
      const r: DriverResult = await runDriver(name, { dsn, release, environment: "bench", trace, parent: hexId(8), traceHeader: header, message: `b6 ${name} ${header}`, tmp: CACHE, timeoutMs: 20 * 60_000 });
      if (r.status !== "ok") {
        continues[name]![header] = r.status === "skip" ? `skip: ${r.reason}` : `fail: ${r.reason}`;
        continue;
      }
      const issue = await waitFor(`${release}'s issue`, async () => ((await mue.api("GET", "/v1/telemetry/issues?project=b6&limit=100")).issues as any[]).find((i) => i.last_release === release), 20_000).catch(() => null);
      const [e] = issue ? ((await mue.api("GET", `/v1/telemetry/issues/${issue.id}/events?limit=1`)).events as any[]) : [];
      continues[name]![header] = !e ? "no event" : e.trace_id === trace;
    }
  }
  await gate.stop();
  await mue.stop();
  const sdkChainOk = Object.values(chains).every((c) => (c as { status: string }).status === "ok");
  const cliOk = wired.cli && Object.values(chains).every((c) => ((c as { real_cli: { status?: string } }).real_cli?.status === "ok"));
  return {
    // Not a pass until Mue's own web page and server are in the chain: the server reports only unhandled 500s and no
    // route of it runs a CLI child, so the bench cannot make them throw on demand.
    status: !sdkChainOk || (wired.cli && !cliOk) ? "fail" : "skip",
    reason: `needs D13: a Mue web page and the Mue server made to throw inside one trace (the server reports only unhandled 500s and runs no CLI child); stood in by @mue/telemetry in Chromium and in a Bun server (sdk_chain, through the real gate and Mue); the real mue CLI's own report: ${wired.cli ? (cliOk ? "in the trace" : "missing") : "not wired"}. D13 wiring found: ${JSON.stringify(wired)}`,
    d13: wired, sdk_chain: chains, continues_incoming: continues,
  };
}

// ---- B7 dual-forward ----------------------------------------------------------------------------------------------------

async function b7(): Promise<Record<string, unknown>> {
  const mue = await startMue();
  const gc = await mue.gateNew();
  const fwd = await mue.project("b7");
  const ca = await mue.project("b7ca", { policy: "residency: ca\n" });
  const sink = sentrySinkMock();
  const served = sink.serve();
  atExit(served.stop);
  const sinkDsn = `http://f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0@${served.url.slice("http://".length)}/77`;
  const secrets = (JSON.parse(readFileSync(SCRUB_CORPUS, "utf8")) as { secrets: { id: string; value: string }[] }).secrets;
  const leaks = (t: string) => secrets.filter((s) => t.includes(s.value)).map((s) => s.id);
  const sendCorpus = async (g: Gate, p: { num: number; key: string }) => {
    const c = mueClient({ dsn: dsnOf(p, "gate.bench"), release: "b7-envelope@1", environment: "bench", mode: "corpus", scrub: false, transport: (url, init) => g.fetch(new Request(url, init)) });
    c.captureException(new Error("b7"));
    await c.flush(5_000);
  };
  const env = { MUE_GATE_UPSTREAM: mue.url, MUE_GATE_ID: gc.id, MUE_GATE_SECRET: gc.secret };
  // Off: no MUE_GATE_FORWARD, nothing reaches the sink.
  const off = createGate(env);
  await sendCorpus(off, fwd);
  await off.flush();
  const offRequests = sink.requests.length;
  // On: the scrubbed envelope byte for byte; never for residency ca.
  const forwarded: Uint8Array[] = [];
  const on = createGate({ ...env, MUE_GATE_FORWARD: JSON.stringify({ b7: sinkDsn, b7ca: sinkDsn }) }, { onForward: (b) => void forwarded.push(b) });
  await sendCorpus(on, fwd);
  await sendCorpus(on, ca);
  await on.flush();
  await waitFor("the sink", async () => sink.requests.length >= offRequests + 1, 10_000).catch(() => null);
  await sleep(200);
  const got = sink.requests.slice(offRequests);
  const byteForByte = got.length === forwarded.length && got.every((r, i) => Buffer.compare(Buffer.from(r.bytes), Buffer.from(forwarded[i]!)) === 0);
  const texts = got.map((r) => new TextDecoder().decode(r.bytes));
  const caBlocked = (await projectCounts(mue.sql, ca.id)).drops.filter((d) => d.reason === "forward_blocked").reduce((n, d) => n + d.count, 0);
  const checks = {
    off_without_env: offRequests === 0,
    on_one_request: got.length === 1,
    byte_for_byte: byteForByte,
    zero_seeded_secrets: texts.every((t) => leaks(t).length === 0),
    residency_ca_never_forwarded: !texts.some((t) => t.includes("b7ca")) && texts.every((t) => !t.includes(ca.key)),
    forward_blocked_counted: caBlocked === 1,
  };
  served.stop();
  await mue.stop();
  return { status: Object.values(checks).every(Boolean) ? "pass" : "fail", checks, forwarded_bytes: got.map((r) => r.bytes.byteLength), leaks: texts.map(leaks) };
}

// ---- B8 scrubbing -------------------------------------------------------------------------------------------------------

const B8_ARMS = { none: { gate: false, client: false }, "client-only": { gate: false, client: true }, "gate-only": { gate: true, client: false }, both: { gate: true, client: true } } as const;
const B8_CLIENTS = ["sentry-browser", "sentry-python", "sentry-bun", "mue-telemetry"] as const;

/** µs per call of `f`, after a warm-up. */
function micro(n: number, f: () => unknown): number {
  for (let i = 0; i < Math.min(50, n); i++) f();
  const t = performance.now();
  for (let i = 0; i < n; i++) f();
  return round(((performance.now() - t) * 1000) / n, 1);
}

async function b8(): Promise<Record<string, unknown>> {
  const mue = await startMue();
  await mue.apply(issuesChannelFiles("eng/bugs", "triage", "ch_telengbugs", "bench"));
  const gc = await mue.gateNew();
  const sink = sentrySinkMock();
  const served = sink.serve();
  atExit(served.stop);
  const sinkHost = served.url.slice("http://".length);
  const cells: { arm: keyof typeof B8_ARMS; client: (typeof B8_CLIENTS)[number]; slug: string; num: number; key: string; id: string; sinkNum: number }[] = [];
  let n = 0;
  for (const arm of Object.keys(B8_ARMS) as (keyof typeof B8_ARMS)[]) {
    for (const client of B8_CLIENTS) {
      const slug = `b8-${arm}-${client}`.replace(/[^a-z0-9-]/g, "-");
      const p = await mue.project(slug, { channel: "eng/bugs" });
      cells.push({ arm, client, slug, ...p, sinkNum: 1000 + n++ });
    }
  }
  const forward = JSON.stringify(Object.fromEntries(cells.map((c) => [c.slug, `http://${"f0".repeat(16)}@${sinkHost}/${c.sinkNum}`])));
  // Two in-process gates: `scrub: false` is a constructor option for these arms only, never an environment variable.
  const wireBytes = new Map<number, number>();
  const serveGate = (scrub: boolean) => {
    const g = createGate({ MUE_GATE_UPSTREAM: mue.url, MUE_GATE_ID: gc.id, MUE_GATE_SECRET: gc.secret, MUE_GATE_FORWARD: forward }, { scrub });
    const s = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const body = new Uint8Array(await req.arrayBuffer());
        const m = /^\/api\/(\d+)\//.exec(new URL(req.url).pathname);
        const num = m ? Number(m[1]) : undefined;
        if (num !== undefined && req.method === "POST") wireBytes.set(num, (wireBytes.get(num) ?? 0) + body.byteLength);
        return g.fetch(new Request(req.url, { method: req.method, headers: req.headers, ...(req.method === "POST" ? { body } : {}) }));
      },
    });
    atExit(() => s.stop(true));
    return { g, host: `127.0.0.1:${s.port}` };
  };
  const gates = { true: serveGate(true), false: serveGate(false) };
  const secrets = (JSON.parse(readFileSync(SCRUB_CORPUS, "utf8")) as { secrets: { id: string; value: string; place: string }[] }).secrets;
  const results: Record<string, Record<string, unknown>> = {};
  for (const cell of cells) {
    const { gate: gateScrub, client: clientScrub } = B8_ARMS[cell.arm];
    const gate = gates[String(gateScrub) as "true" | "false"];
    const dsn = dsnOf(cell, gate.host);
    log(`B8 ${cell.arm} × ${cell.client}`);
    const o = { dsn, release: `b8@1`, environment: "bench", mode: "corpus" as const, scrub: clientScrub, tmp: CACHE };
    let r: DriverResult;
    if (cell.client === "mue-telemetry") {
      const c = mueClient(o);
      c.captureException(new Error("b8"));
      const t = performance.now();
      r = (await c.flush(10_000)) ? { status: "ok", out: {}, ms: performance.now() - t } : { status: "fail", reason: "flush timed out", ms: 0 };
    } else r = await runDriver(cell.client === "sentry-browser" ? "browser-sentry" : cell.client === "sentry-python" ? "python" : "bun", o);
    await gate.g.flush();
    if (r.status !== "ok") {
      results[`${cell.arm}/${cell.client}`] = { status: r.status, reason: r.reason };
      continue;
    }
    await waitFor(`${cell.slug}'s issue`, async () => (await projectCounts(mue.sql, cell.id)).issues.length > 0, 20_000).catch(() => null);
    await emitted(mue.sql).catch(() => null);
    await sleep(100);
    // The dump: every telemetry row of the project, its threads' messages, `errors show` as JSON, the forward sink.
    const dump: string[] = [];
    const issueIds = (await mue.sql<{ id: string }[]>`select id from telemetry.error_issues where project_id = ${cell.id}`).map((x) => x.id);
    for (const q of [
      mue.sql`select row_to_json(x)::text t from telemetry.error_events x where project_id = ${cell.id}`,
      mue.sql`select row_to_json(x)::text t from telemetry.error_issues x where project_id = ${cell.id}`,
      mue.sql`select row_to_json(x)::text t from telemetry.error_issue_transitions x where issue_id = any(${issueIds})`,
      mue.sql`select row_to_json(x)::text t from telemetry.error_issue_hourly x where issue_id = any(${issueIds})`,
      mue.sql`select row_to_json(x)::text t from telemetry.error_issue_users x where issue_id = any(${issueIds})`,
      mue.sql`select row_to_json(x)::text t from telemetry.releases x where project_id = ${cell.id}`,
      mue.sql`select row_to_json(x)::text t from telemetry.ingest_drops x where project_id = ${cell.id}`,
      mue.sql`select m.body t from messages m join threads th on th.id = m.thread_id where th.title like any(${issueIds.map((i) => `%${i}`)})`,
    ]) dump.push(...(await q).map((x) => String((x as { t: string }).t)));
    for (const id of issueIds) dump.push(JSON.stringify(await mue.api("GET", `/v1/telemetry/issues/${id}`)));
    const sinkText = sink.requests.filter((q) => q.path.startsWith(`/api/${cell.sinkNum}/`)).map((q) => new TextDecoder().decode(q.bytes)).join("\n");
    const where = { mue: dump.join("\n"), sink: sinkText };
    const leaked = secrets.filter((s) => where.mue.includes(s.value) || where.sink.includes(s.value));
    results[`${cell.arm}/${cell.client}`] = {
      status: "ok", leaks: leaked.length, leaked_places: [...new Set(leaked.map((s) => s.place))], leaked_ids: leaked.map((s) => s.id),
      in_mue: secrets.filter((s) => where.mue.includes(s.value)).length, in_sink: secrets.filter((s) => where.sink.includes(s.value)).length,
      wire_bytes: wireBytes.get(cell.num) ?? null, ...(typeof r.out["scrub_us"] === "number" ? { client_scrub_us: round(r.out["scrub_us"] as number, 1) } : {}),
    };
  }
  served.stop();
  // Costs, measured in this process on the corpus event: the client-side scrubber (@mue/telemetry and mueScrub for the
  // official JS SDKs share it), and the gate's whole handling with scrubbing on vs off.
  const ev = corpusEvent();
  const s = scrubber();
  const hooks = mueScrub();
  const clientUs = { scrubber_event: micro(scale.microN, () => s.event(ev)), mueScrub_beforeSend: micro(scale.microN, () => hooks.beforeSend(structuredClone(ev) as object)) };
  const answer = JSON.stringify({ accepted: 1, stored: 1, counted: 0, dropped: 0, directives: {} });
  const fakeMue = async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === GATE_CONFIG_PATH) return Response.json({ version: "m", projects: [{ num: 1, slug: "m", keys: [{ public_key: "c".repeat(32), allowed_origins: [], environment: null }], allowed_origins: [], gate_limits: { key: 1e9, fingerprint: 1e9, analytics: 1e9 }, scrub: { keys: [], patterns: [] }, residency: "any", forward: "allowed" }] });
    if (path === INGEST_PATH) return new Response(answer, { headers: { "content-type": "application/json" } });
    return new Response(null, { status: 404 });
  };
  const env0 = corpus[0]!;
  const corpusEnvelope = new TextEncoder().encode(`{}\n{"type":"event"}\n${JSON.stringify(ev)}\n`);
  const gateUs = async (scrub: boolean, body: Uint8Array) => {
    const g = createGate({ MUE_GATE_UPSTREAM: "http://mue.bench", MUE_GATE_ID: "tg_m", MUE_GATE_SECRET: newSecret() }, { scrub, fetch: fakeMue });
    const req = () => new Request("http://gate.bench/api/1/envelope/", { method: "POST", headers: { "x-sentry-auth": `Sentry sentry_key=${"c".repeat(32)}` }, body: body as BodyInit });
    for (let i = 0; i < 20; i++) await g.fetch(req());
    const t = performance.now();
    const N = Math.min(scale.microN, 500);
    for (let i = 0; i < N; i++) await g.fetch(req());
    const us = ((performance.now() - t) * 1000) / N;
    await g.flush();
    return round(us, 1);
  };
  const gateCost = {
    seeded_corpus_event: { scrub_on_us: await gateUs(true, corpusEnvelope), scrub_off_us: await gateUs(false, corpusEnvelope) },
    benchmark_corpus_event: { scrub_on_us: await gateUs(true, env0.envelope), scrub_off_us: await gateUs(false, env0.envelope) },
  };
  // Client bytes for the Mue SDK: the request body with and without the client's scrubber.
  const bodyBytes = async (scrub: boolean) => {
    let bytes = 0;
    const c = mueClient({ dsn: "http://k@gate.bench/1", release: "b8@1", environment: "bench", mode: "corpus", scrub, transport: async (_u, init) => {
      bytes += typeof init.body === "string" ? new TextEncoder().encode(init.body).byteLength : (init.body as Uint8Array).byteLength;
      return new Response("{}");
    } });
    c.captureException(new Error("b8"));
    await c.flush(1000);
    return bytes;
  };
  const clientBytes = {
    "mue-telemetry": { scrub_on: await bodyBytes(true), scrub_off: await bodyBytes(false) },
  };
  await mue.stop();
  const cellsOk = Object.values(results).filter((r) => r["status"] === "ok");
  const zeroWhereGate = Object.entries(results).filter(([k]) => k.startsWith("gate-only/") || k.startsWith("both/")).every(([, r]) => r["status"] !== "ok" || r["leaks"] === 0);
  const ran = cellsOk.length === cells.length;
  return {
    status: zeroWhereGate && ran ? "pass" : zeroWhereGate ? "skip" : "fail",
    ...(ran ? {} : { reason: `cells that did not run: ${Object.entries(results).filter(([, r]) => r["status"] !== "ok").map(([k, r]) => `${k} (${r["status"]}: ${String(r["reason"]).slice(0, 120)})`).join("; ")}` }),
    pass_criterion: "zero leaks in every gate-only and both cell (the gate always scrubs; S3); client-only and none are recorded",
    leak_definition: "a seeded value in the project's telemetry rows, its threads' messages, errors.show JSON or the forward sink",
    seeded: secrets.length, cells: results, client_us_per_event: clientUs, client_bytes: clientBytes, gate_us_per_event: gateCost,
  };
}

// ---- B9 suite -------------------------------------------------------------------------------------------------------------

async function b9(): Promise<Record<string, unknown>> {
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: TMP!, USER: process.env["USER"] ?? "" };
  const out: Record<string, unknown> = {};
  if (scale.fullCheck) {
    const r = await runProcess(["bun", "run", "check"], { cwd: APP, env, timeoutMs: 60 * 60_000 });
    out["check"] = { code: r.code, seconds: round(r.ms / 1000, 1), tail: r.stderr.split("\n").filter((l) => /\bpass\b|\bfail\b|Ran /.test(l)).slice(-4) };
  } else {
    // Smoke: the typecheck only (the full suite is the `mock` step's, at full scale).
    const r = await runProcess([process.execPath, join(APP, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", "."], { cwd: APP, env, timeoutMs: 600_000 });
    out["typecheck"] = { code: r.code, seconds: round(r.ms / 1000, 1), errors: (r.stdout.match(/error TS\d+/g) ?? []).length, files_with_errors: [...new Set(r.stdout.split("\n").map((l) => /^([^(]+)\(\d+,\d+\): error/.exec(l)?.[1]).filter(Boolean))] };
  }
  const e2e = await runProcess(["bun", "test", "test/telemetry-e2e.test.ts", "--rerun-each", String(scale.e2eRuns)], { cwd: APP, env, timeoutMs: 30 * 60_000 });
  const m = /(\d+) pass[\s\S]*?(\d+) fail/.exec(e2e.stderr);
  out["e2e"] = { runs: scale.e2eRuns, code: e2e.code, pass: m ? Number(m[1]) : null, fail: m ? Number(m[2]) : null, seconds: round(e2e.ms / 1000, 1) };
  const check = (out["check"] ?? out["typecheck"]) as { code: number };
  return { status: e2e.code === 0 && check.code === 0 ? "pass" : "fail", ...out };
}

// ---- B10 GlitchTip baseline ---------------------------------------------------------------------------------------------

async function b10(): Promise<Record<string, unknown>> {
  if (!Bun.which("docker")) return { status: "skip", reason: "docker is not installed" };
  const compose = join(FIXTURES, "glitchtip-compose.yml");
  const project = `mue-bench-${process.pid}`;
  const port = await freePort();
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", GLITCHTIP_PORT: String(port) };
  const dc = (args: string[], timeoutMs = 600_000) => runProcess(["docker", "compose", "-p", project, "-f", compose, ...args], { cwd: FIXTURES, env, timeoutMs });
  const pull = await dc(["pull", "--quiet"]);
  if (pull.code !== 0) return { status: "skip", reason: `image pull failed: ${pull.stderr.slice(-400)}` };
  atExit(() => dc(["down", "-v", "--remove-orphans"], 120_000));
  try {
    const up = await dc(["up", "-d", "--wait"], 300_000);
    if (up.code !== 0) return { status: "skip", reason: `docker compose up failed: ${up.stderr.slice(-400)}` };
    const base = `http://127.0.0.1:${port}`;
    const H = { authorization: `Bearer ${"d".repeat(64)}`, "content-type": "application/json" };
    const gt = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(base + path, { ...init, headers: H });
      if (!res.ok) throw new Error(`GlitchTip ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return { json: (await res.json()) as any, link: res.headers.get("link") ?? "" };
    };
    const newProject = async (name: string) => {
      const p = (await gt("/api/0/teams/org/team/projects/", { method: "POST", body: JSON.stringify({ name, platform: "javascript" }) })).json;
      const keys = (await gt(`/api/0/projects/org/${p.slug}/keys/`)).json as { dsn: { public: string } }[];
      const d = parseDsn(keys[0]!.dsn.public);
      return { id: Number(p.id), key: d.publicKey, dsn: keys[0]!.dsn.public };
    };
    const issueCount = async (projectId: number) => {
      let n = 0;
      let path: string | null = `/api/0/organizations/org/issues/?project=${projectId}&limit=100`;
      while (path) {
        const r: { json: unknown[]; link: string } = await gt(path);
        n += r.json.length;
        const next = /<([^>]+)>; rel="next"; results="true"/.exec(r.link)?.[1];
        path = next ? next.replace(/^https?:\/\/[^/]+/, "") : null;
      }
      return n;
    };
    const settled = async (projectId: number) => {
      let last = -1;
      for (let i = 0; i < 60; i++) {
        const n = await issueCount(projectId);
        if (n === last && n > 0) return n;
        last = n;
        await sleep(2_000);
      }
      return last;
    };
    // CPU seconds of every container of the project (cgroup v2 cpu.stat): GlitchTip is not pinned like the gate, so its
    // events per CPU-second is the comparable number.
    const ids = (await dc(["ps", "-q"])).stdout.split("\n").filter(Boolean);
    const cpu = () => ids.reduce((n, id) => {
      const full = Bun.spawnSync(["docker", "inspect", "-f", "{{.Id}}", id]).stdout.toString().trim();
      try {
        return n + Number(/usage_usec (\d+)/.exec(readFileSync(`/sys/fs/cgroup/system.slice/docker-${full}.scope/cpu.stat`, "utf8"))![1]) / 1e6;
      } catch {
        return NaN;
      }
    }, 0);
    // B4's arm A traffic: the corpus envelopes, 32 connections.
    const p4 = await newProject("bench-b4");
    log("B10 B4 traffic");
    const c4 = cpu();
    const l = await load(corpusTarget(base, { num: p4.id, key: p4.key }), scale.conns, scale.b10Seconds);
    const b4Issues = await settled(p4.id);
    // Until its queue is drained (issues settled): the CPU the events cost, not only their acceptance.
    const b4Cpu = cpu() - c4;
    // B5's arm A traffic: @sentry/bun's crash loop.
    const p5 = await newProject("bench-b5");
    log(`B10 B5 traffic: ${scale.b5Rate}/min for ${scale.b5Seconds} s`);
    const c5 = cpu();
    const loop = await crashLoop(p5.dsn);
    const b5Issues = await settled(p5.id);
    const b5Cpu = cpu() - c5;
    return {
      status: "pass", image: "glitchtip/glitchtip:7.0.0", unpinned: true,
      b4_arm_a: { ...l, issues: b4Issues, corpus_events: corpus.length, cpu_s: round(b4Cpu), events_per_cpu_s: round(l.ok / b4Cpu, 1) },
      b5_arm_a: { sent: loop.sent, noise_sent: loop.noise, issues: b5Issues, expected_issues: 6, cpu_s: round(b5Cpu) },
    };
  } finally {
    await dc(["down", "-v", "--remove-orphans"], 120_000);
  }
}

// ---- main ---------------------------------------------------------------------------------------------------------------

const p2 = p2Sections({
  scaleName, RUN, CACHE, TMP: TMP!, CORE, log, atExit, freePort, waitFor, quantile, round, cpuSeconds, readLog, startMue, startGate, startMueMock, load, probe, threadsFor, micro, viteBuild, webBytes,
});
const p3 = p3Sections({
  scaleName, RUN, CACHE, TMP: TMP!, CORE, log, atExit, freePort, waitFor, quantile, round, cpuSeconds, readLog, startMue, startGate, startMueMock, load, probe, threadsFor, micro, viteBuild, webBytes,
});
const RUNNERS: Record<Section, () => Promise<Record<string, unknown>>> = {
  B1: b1, B2: b2, B3: b3, B4: b4, B5: b5, B6: b6, B7: b7, B8: b8, B9: b9, B10: b10, B11: p2.b11, B12: p2.b12, B13: p2.b13, B14: p2.b14, B15: p2.b15, B16: p2.b16, B17: p2.b17,
  B18: p3.b18, B19: p3.b19, B20: p3.b20, B21: p3.b21, B22: p3.b22,
};
const todo = sectionArg === "ALL" ? [...SECTIONS] : (sectionArg.split(",") as Section[]);
const report = { scale: scaleName, started: new Date().toISOString(), host: { cpus: availableParallelism(), chromium: existsSync(CHROMIUM) ? CHROMIUM : null, pinned_core: CORE }, sections: [] as Record<string, unknown>[] };
const write = () => writeFileSync(outFile!, `${JSON.stringify(report, null, 2)}\n`);
try {
  for (const s of todo) {
    const t = performance.now();
    log(`${s} …`);
    let r: Record<string, unknown>;
    try {
      r = await RUNNERS[s]();
    } catch (e) {
      r = { status: "fail", reason: (e as Error).stack?.slice(0, 1200) ?? String(e) };
    }
    await cleanup();
    report.sections.push({ section: s, ...r, seconds: round((performance.now() - t) / 1000, 1) });
    write();
    log(`${s}: ${String(r["status"])}`);
  }
} finally {
  await cleanup();
  rmSync(RUN, { recursive: true, force: true });
}
write();
const failed = report.sections.filter((s) => s["status"] === "fail").map((s) => s["section"]);
console.log(JSON.stringify({ out: outFile, statuses: Object.fromEntries(report.sections.map((s) => [s["section"], s["status"]])) }));
process.exit(failed.length ? 1 : 0);
