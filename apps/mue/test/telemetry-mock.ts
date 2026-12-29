// The telemetry mocks (plan "Mocks", Step 9), shared by test/telemetry-e2e.test.ts and scripts/telemetry-bench.ts:
// - SDK drivers: in-process for JS (@mue/telemetry), Chromium through playwright-core for the browser,
//   subprocesses for @sentry/bun, sentry-python, sentry-java, sentry-go and the Rust `sentry` crate
//   (test/fixtures/telemetry/drivers/). Every version is pinned (PINS); toolchain caches and downloads go under the
//   caller's temp folder; a missing toolchain or a failed download is a skip with its reason, never a pass.
// - A fake wrapper: an agent's wrapper taking offers on the issues channel and counting them (in-process or over HTTP).
// - The clock: the gate's is injectable (`gateClock`). Mue's minute and hour buckets are Postgres `now()` inside the
//   ingest transaction and cannot be faked; `rowClock` ages the rows instead (an issue's store minute, an ignore period).
//
// Driver contract (environment variables; the in-process and browser drivers take the same fields):
//   DSN, RELEASE, ENVIRONMENT; TRACE_ID + PARENT_SPAN_ID: the incoming trace the driver continues before it reports,
//   handed over as TRACE_HEADER (`sentry-trace`, the default; `traceparent`; `both`); MESSAGE: the known error's
//   message; MODE `error` (throw and capture it) or `corpus` (send scrub-corpus.json's event, B8; CORPUS is its path)
//   or `loop` (@sentry/bun only: B5's crash loop, RATE a minute for SECONDS); SCRUB=1: Mue's scrubber in the SDK's hooks
//   (`mueScrub` / `mue_scrub.py`). A driver flushes, exits 0 and prints one JSON line (`{"ok":true, ...}`).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "../src/server/context.ts";
import type { Sql } from "../src/server/db.ts";
import * as w from "../src/server/work.ts";
import { init as initMue, type Client, type Options } from "../src/sdk/telemetry.ts";
import type { TelemetryEvent } from "../src/telemetry/event.ts";

export const APP = join(import.meta.dir, "..");
export const FIXTURES = join(APP, "test/fixtures/telemetry");
export const DRIVERS = join(FIXTURES, "drivers");
export const SCRUB_CORPUS = join(FIXTURES, "scrub-corpus.json");

/** Every SDK and tool version the drivers run, pinned. */
export const PINS = {
  sentryJs: "10.78.0",
  playwrightCore: "1.65.1",
  sentryPython: "2.75.0",
  brotli: "1.2.0",
  sentryJava: { version: "8.64.0", sha256: "3fa99cd4218f05f3926398a2721a4a126b83a47182b6096440cc27f3817d34d5" },
  sentryGo: "v0.50.0",
  sentryRust: "0.49.6",
} as const;

export const DRIVER_NAMES = ["browser-sentry", "browser-mue", "bun", "python", "python-brotli", "java", "go", "rust", "mue"] as const;
export type DriverName = (typeof DRIVER_NAMES)[number];

export interface DriverOptions {
  dsn: string;
  release: string;
  environment: string;
  trace?: string;
  parent?: string;
  traceHeader?: "sentry-trace" | "traceparent" | "both";
  message?: string;
  mode?: "error" | "corpus";
  scrub?: boolean;
  /** Browser drivers only (B6): the page then calls this URL with its trace headers. */
  callUrl?: string;
  /** Caches, downloads and build outputs (never /tmp: it is a small tmpfs). */
  tmp: string;
  timeoutMs?: number;
}

export type DriverResult =
  | { status: "ok"; out: Record<string, unknown>; ms: number }
  | { status: "skip"; reason: string }
  | { status: "fail"; reason: string; ms: number };

const lastJson = (text: string): Record<string, unknown> | null => {
  for (const line of text.trim().split("\n").reverse()) {
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === "object") return v as Record<string, unknown>;
    } catch {
      // not the result line
    }
  }
  return null;
};

function contractEnv(o: DriverOptions): Record<string, string> {
  const e: Record<string, string> = {
    DSN: o.dsn, RELEASE: o.release, ENVIRONMENT: o.environment, MESSAGE: o.message ?? "mue driver known error", MODE: o.mode ?? "error", SCRUB: o.scrub ? "1" : "0", CORPUS: SCRUB_CORPUS,
  };
  if (o.trace && o.parent) Object.assign(e, { TRACE_ID: o.trace, PARENT_SPAN_ID: o.parent, TRACE_HEADER: o.traceHeader ?? "sentry-trace" });
  return e;
}

/** A child process with a deadline; its last JSON line is the result. */
export async function runProcess(cmd: string[], o: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<{ code: number; stdout: string; stderr: string; ms: number; timedOut: boolean }> {
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { cwd: o.cwd, env: o.env, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill("SIGKILL");
  }, o.timeoutMs);
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, stdout, stderr, ms: performance.now() - t0, timedOut };
}

const tail = (s: string, n = 600) => (s.length > n ? `…${s.slice(-n)}` : s).trim();

async function subprocess(cmd: string[], cwd: string, env: Record<string, string>, o: DriverOptions): Promise<DriverResult> {
  const r = await runProcess(cmd, { cwd, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: o.tmp, ...env, ...contractEnv(o) }, timeoutMs: o.timeoutMs ?? 120_000 });
  const out = lastJson(r.stdout);
  if (r.timedOut) return { status: "fail", reason: `timed out after ${o.timeoutMs ?? 120_000} ms: ${tail(r.stderr)}`, ms: r.ms };
  if (r.code !== 0 || !out?.["ok"]) return { status: "fail", reason: `exit ${r.code}: ${tail(r.stderr || r.stdout)}`, ms: r.ms };
  return { status: "ok", out, ms: r.ms };
}

const missing = (tool: string): DriverResult | null => (Bun.which(tool) ? null : { status: "skip", reason: `${tool} is not installed` });

/** The sentry-java core jar from Maven Central, checked against its pinned SHA-256; cached under `tmp`. */
async function javaJar(tmp: string): Promise<string | DriverResult> {
  const dir = join(tmp, "drivers/java");
  mkdirSync(dir, { recursive: true });
  const { version, sha256 } = PINS.sentryJava;
  const jar = join(dir, `sentry-${version}.jar`);
  const ok = () => existsSync(jar) && createHash("sha256").update(readFileSync(jar)).digest("hex") === sha256;
  if (ok()) return jar;
  const url = `https://repo1.maven.org/maven2/io/sentry/sentry/${version}/sentry-${version}.jar`;
  try {
    const res = await fetch(url);
    if (!res.ok) return { status: "skip", reason: `download ${url}: HTTP ${res.status}` };
    writeFileSync(jar, new Uint8Array(await res.arrayBuffer()));
  } catch (e) {
    return { status: "skip", reason: `download ${url}: ${(e as Error).message}` };
  }
  return ok() ? jar : { status: "skip", reason: `${url}: SHA-256 differs from the pinned one` };
}

/** The Rust driver's binary, built once with the committed Cargo.lock (`--locked`). */
async function rustBinary(o: DriverOptions): Promise<string | DriverResult> {
  const env = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", CARGO_HOME: join(o.tmp, "cargo"), CARGO_TARGET_DIR: join(o.tmp, "cargo-target"), TMPDIR: o.tmp };
  const bin = join(env.CARGO_TARGET_DIR, "release/mue-telemetry-driver");
  const r = await runProcess(["cargo", "build", "--release", "--locked", "-q"], { cwd: join(DRIVERS, "rust"), env, timeoutMs: 15 * 60_000 });
  if (r.code !== 0 || !existsSync(bin)) return { status: "skip", reason: `cargo build failed (${r.code}${r.timedOut ? ", timed out" : ""}): ${tail(r.stderr)}` };
  return bin;
}

/** One SDK reporting once (B1), or the corpus (B8), to `o.dsn`. */
export async function runDriver(name: DriverName, o: DriverOptions): Promise<DriverResult> {
  switch (name) {
    case "mue":
      return inProcess(o);
    case "browser-sentry":
    case "browser-mue":
      return browserDriver(name.slice("browser-".length) as "sentry" | "mue", o);
    case "bun":
      return subprocess([process.execPath, join(DRIVERS, "bun/driver.ts")], APP, {}, o);
    case "python":
    case "python-brotli": {
      const m = missing("uv");
      if (m) return m;
      const withs = ["--with", `sentry-sdk==${PINS.sentryPython}`, ...(name === "python-brotli" ? ["--with", `brotli==${PINS.brotli}`] : [])];
      const r = await subprocess(["uv", "run", "--quiet", "--no-project", ...withs, "python", join(DRIVERS, "python/driver.py")], APP, { UV_CACHE_DIR: join(o.tmp, "uv-cache"), PYTHONDONTWRITEBYTECODE: "1" }, o);
      if (r.status === "ok" && r.out["brotli"] !== (name === "python-brotli")) return { status: "fail", reason: `brotli module present: ${r.out["brotli"]}`, ms: r.ms };
      return r;
    }
    case "java": {
      const m = missing("java");
      if (m) return m;
      const jar = await javaJar(o.tmp);
      if (typeof jar !== "string") return jar;
      return subprocess(["java", "-cp", jar, join(DRIVERS, "java/Driver.java")], APP, {}, o);
    }
    case "go": {
      const m = missing("go");
      if (m) return m;
      const g = join(o.tmp, "go");
      return subprocess(["go", "run", "."], join(DRIVERS, "go"), { GOPATH: g, GOCACHE: join(g, "cache"), GOMODCACHE: join(g, "mod"), GOFLAGS: "-modcacherw -mod=readonly", GOTOOLCHAIN: "local" }, { timeoutMs: 300_000, ...o });
    }
    case "rust": {
      const m = missing("cargo");
      if (m) return m;
      const bin = await rustBinary(o);
      if (typeof bin !== "string") return bin;
      return subprocess([bin], APP, {}, o);
    }
  }
}

/** The headers a driver is handed for its incoming trace. */
export function incomingHeaders(o: Pick<DriverOptions, "trace" | "parent" | "traceHeader">): Record<string, string> {
  const h: Record<string, string> = {};
  if (!o.trace || !o.parent) return h;
  const which = o.traceHeader ?? "sentry-trace";
  if (which !== "traceparent") h["sentry-trace"] = `${o.trace}-${o.parent}-1`;
  if (which !== "sentry-trace") h["traceparent"] = `00-${o.trace}-${o.parent}-01`;
  return h;
}

/** The corpus event a client is handed in corpus mode (its own event_id). */
export const corpusEvent = (): TelemetryEvent => (JSON.parse(readFileSync(SCRUB_CORPUS, "utf8")) as { event: TelemetryEvent }).event;

/** @mue/telemetry in this process (autoCapture off: the test runner's handlers stay its own). */
export function mueClient(o: Omit<DriverOptions, "tmp"> & { transport?: Options["transport"] }): Client {
  const corpus = o.mode === "corpus" ? (({ event_id: _, ...e }) => e)(corpusEvent()) : null;
  const client = initMue({
    dsn: o.dsn, release: o.release, environment: o.environment, scrub: o.scrub ?? true, autoCapture: false,
    ...(o.transport ? { transport: o.transport } : {}),
    // Corpus mode: the whole corpus event through beforeSend, which runs before the client's scrubber.
    ...(corpus ? { beforeSend: (ev: TelemetryEvent) => ({ ...corpus, event_id: ev.event_id, release: ev.release, environment: ev.environment }) as TelemetryEvent } : {}),
  });
  const h = incomingHeaders(o);
  if (Object.keys(h).length) client.continueTrace((n) => h[n]);
  return client;
}

async function inProcess(o: DriverOptions): Promise<DriverResult> {
  const t0 = performance.now();
  const client = mueClient(o);
  try {
    throw new Error(o.message ?? "mue driver known error");
  } catch (e) {
    client.captureException(e);
  }
  const ok = await client.flush(o.timeoutMs ?? 10_000);
  const ms = performance.now() - t0;
  return ok ? { status: "ok", out: { ok, sdk: "mue.telemetry" }, ms } : { status: "fail", reason: "flush timed out", ms };
}

// ---- the browser driver: Chromium (/usr/bin/chromium) through playwright-core -------------------------------------------

export const CHROMIUM = process.env["MUE_CHROMIUM"] ?? "/usr/bin/chromium";
let bundle: Promise<string | DriverResult> | null = null;

/** drivers/browser/entry.ts bundled for the browser once per process. */
function browserBundle(tmp: string): Promise<string | DriverResult> {
  bundle ??= (async () => {
    const outdir = join(tmp, "drivers/browser");
    const r = await Bun.build({ entrypoints: [join(DRIVERS, "browser/entry.ts")], outdir, target: "browser", format: "iife", minify: false });
    if (!r.success) return { status: "skip", reason: `Bun.build failed: ${r.logs.map(String).join("; ").slice(0, 400)}` } as DriverResult;
    return await r.outputs[0]!.text();
  })();
  return bundle;
}

async function browserDriver(sdk: "sentry" | "mue", o: DriverOptions): Promise<DriverResult> {
  if (!existsSync(CHROMIUM)) return { status: "skip", reason: `no Chromium at ${CHROMIUM}` };
  let pw: typeof import("playwright-core");
  try {
    pw = await import("playwright-core");
  } catch (e) {
    return { status: "skip", reason: `playwright-core is not resolvable: ${(e as Error).message}` };
  }
  const js = await browserBundle(o.tmp);
  if (typeof js !== "string") return js;
  const config = {
    sdk, dsn: o.dsn, release: o.release, environment: o.environment, trace: o.trace, parent: o.parent, traceHeader: o.traceHeader, message: o.message ?? "mue driver known error",
    mode: o.mode ?? "error", scrub: !!o.scrub, ...(o.mode === "corpus" ? { corpus: corpusEvent() } : {}), ...(o.callUrl ? { callUrl: o.callUrl } : {}),
  };
  const html = `<!doctype html><meta charset="utf-8"><title>driver</title><script>window.DRIVER=${JSON.stringify(config).replace(/</g, "\\u003c")}</script><script src="/entry.js"></script>`;
  const page = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (r) => (new URL(r.url).pathname === "/entry.js" ? new Response(js, { headers: { "content-type": "text/javascript" } }) : new Response(html, { headers: { "content-type": "text/html" } })),
  });
  const t0 = performance.now();
  const browser = await pw.chromium.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage();
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(`http://127.0.0.1:${page.port}/`);
    const done = await p.waitForFunction(() => (window as unknown as { DRIVER_DONE?: unknown }).DRIVER_DONE, null, { timeout: o.timeoutMs ?? 30_000 }).then((h) => h.jsonValue() as Promise<Record<string, unknown>>);
    const ms = performance.now() - t0;
    if (!done["ok"]) return { status: "fail", reason: `page: ${String(done["error"] ?? "flush timed out")} ${errors.join("; ")}`.trim(), ms };
    return { status: "ok", out: done, ms };
  } catch (e) {
    return { status: "fail", reason: (e as Error).message.slice(0, 400), ms: performance.now() - t0 };
  } finally {
    await browser.close();
    void page.stop(true);
  }
}

// ---- the fake wrapper ---------------------------------------------------------------------------------------------------

/** An agent and an issues channel it works (`channels/<path>/channel.yaml` with a run process and its `work` grant). */
export function issuesChannelFiles(path: string, agent: string, id = `ch_tel${path.replace(/[^a-z0-9]/g, "")}`, steward = "ada"): Record<string, string> {
  const parts = path.split("/");
  const files: Record<string, string> = {
    [`people/members/${agent}.yaml`]: `id: mb_tel${agent}\nname: ${agent}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ${steward}\n`,
    [`channels/${path}/channel.yaml`]: `schema: 1\nid: ${id}\ntitle: Issues\ndescription: Error issues.\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done:\n      kind: settle\n      description: done\naccess:\n  grants:\n    work: [member:${agent}]\n`,
  };
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    files[`channels/${parent}/channel.yaml`] = `schema: 1\nid: ch_tel${parent.replace(/[^a-z0-9]/g, "")}p\ntitle: ${parent}\n`;
  }
  return files;
}

/** What the wrapper advertises: one run matching `issuesChannelFiles`' process, room for every offer. */
export const WRAPPER_ADVERT = { workspaces: ["monorepo"], capacity: 100, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] };

export interface FakeWrapper {
  /** Take every offer there is now; returns how many this call took. */
  poll(): Promise<number>;
  /** Threads offered, in order (an offer is one entry). */
  offers: string[];
}

/** In-process: the agent's wrapper row and its offers through `work.offer`, as `host.offer` serves them. */
export async function fakeWrapper(ctx: Ctx, agentId: string): Promise<FakeWrapper> {
  await ctx.sql`insert into hosts (id, member_id, adverts, last_seen_at) values (${agentId}, ${agentId}, ${ctx.sql.json(WRAPPER_ADVERT as never)}, now())
                on conflict (id) do update set adverts = excluded.adverts, last_seen_at = now()`;
  const offers: string[] = [];
  return {
    offers,
    async poll() {
      let n = 0;
      for (;;) {
        const o = await w.offer(ctx, agentId);
        if (!o) return n;
        offers.push(o.thread.id);
        n++;
      }
    },
  };
}

/** Over HTTP: a host session (from a host ticket, `host.enrol`), `host.hello` with the advert, `host.offer` without waiting. */
export async function httpWrapper(base: string, hostTicket: string): Promise<FakeWrapper> {
  const post = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as Record<string, any>;
  };
  const { token } = await post("/v1/host/enrol", { ticket: hostTicket, instance_id: "bench-wrapper" });
  await post("/v1/host/hello", { ...WRAPPER_ADVERT, version: "bench" }, token);
  const offers: string[] = [];
  return {
    offers,
    async poll() {
      let n = 0;
      for (;;) {
        const r = await post("/v1/host/offer", { wait_ms: 0 }, token);
        const id = r["thread"]?.["id"] as string | undefined;
        if (!id) return n;
        offers.push(id);
        n++;
      }
    },
  };
}

// ---- the clock ----------------------------------------------------------------------------------------------------------

/** The gate's clock (`createGate(env, { now })`): token buckets, the config cache's 30 s, directives' expiry. */
export function gateClock(start = Date.now()): { t: number; now: () => number; advance(ms: number): void } {
  const c = { t: start, now: () => c.t, advance: (ms: number) => void (c.t += ms) };
  return c;
}

/**
 * Mue's buckets run on Postgres `now()` in the ingest transaction, which a test cannot move; this ages rows instead.
 * `endMinute`: the issue's store-cap minute is over (the next event starts a new one). `endIgnore`: an ignore period ended.
 */
export function rowClock(tsql: Sql) {
  return {
    endMinute: (issueId: string) => tsql`update telemetry.error_issues set minute_at = minute_at - interval '1 minute' where id = ${issueId}`,
    endIgnore: (issueId: string) => tsql`update telemetry.error_issues set ignored_until = now() - interval '1 second' where id = ${issueId} and ignored_until is not null`,
  };
}

// ---- P2: PostHog drivers and browser checks (B13, B15, B17) ----------------------------------------------------------
// Unmodified PostHog SDKs pointed at the gate as their host (plan P2 "Mocks"): posthog-node in process, posthog-python
// and posthog-android's JVM core (`com.posthog:posthog`) as subprocesses, posthog-js in Chromium. `runPosthogDriver`
// captures one event and reads one flag by remote evaluation; `posthogParity` is B13's hash oracle (local evaluation over
// the gate's definitions route); `browserCheck` runs @mue/telemetry or @sentry/browser in Chromium for B15's headless
// feedback (DOM mutations and styles counted) and B13's `contexts.flags`. Every version pinned; a missing toolchain or a
// failed download is a skip with its reason.

/** P2's driver pins (posthog-js 1.458.1, posthog-node 6.8.4 and @sentry/browser 10.78.0 are devDependencies). */
export const PINS_P2 = {
  posthogPython: "8.2.7",
  /** The JVM core and its runtime jars (Maven Central), each checked against its SHA-256. */
  posthogJvm: [
    { path: "com/posthog/posthog/7.0.0/posthog-7.0.0.jar", sha256: "743fa2fafd7e67c55fcd001dd328c811458ce239de2a2814c4131ce142ab1195" },
    { path: "org/jetbrains/kotlin/kotlin-stdlib/2.1.21/kotlin-stdlib-2.1.21.jar", sha256: "263bdc679e1f62012db7b091796279b6d71cf36f4797a98ff1ace05835f201c8" },
    { path: "org/jetbrains/kotlin/kotlin-stdlib-jdk7/2.1.21/kotlin-stdlib-jdk7-2.1.21.jar", sha256: "966846172e1052cb5b34d7b34647a64799b33f6da816509f7825c56f55895234" },
    { path: "org/jetbrains/kotlin/kotlin-stdlib-jdk8/2.1.21/kotlin-stdlib-jdk8-2.1.21.jar", sha256: "87b4f956de27401446227e474ac7a31acff0d0a8087160c54288c1e6f46a67e6" },
    { path: "org/jetbrains/annotations/13.0/annotations-13.0.jar", sha256: "ace2a10dc8e2d5fd34925ecac03e4988b2c0f851650c94b8cef49ba1bd111478" },
    { path: "com/google/code/gson/gson/2.10.1/gson-2.10.1.jar", sha256: "4241c14a7727c34feea6507ec801318a3d4a90f070e4525681079fb94ee4c593" },
    { path: "com/squareup/okhttp3/okhttp/4.12.0/okhttp-4.12.0.jar", sha256: "b1050081b14bb7a3a7e55a4d3ef01b5dcfabc453b4573a4fc019767191d5f4e0" },
    { path: "com/squareup/okio/okio-jvm/3.11.0/okio-jvm-3.11.0.jar", sha256: "2d22541a192f901a45c95274567d6957ac1ed613d49e41db4e5e5d86139cf022" },
  ],
} as const;

export const POSTHOG_DRIVERS = ["posthog-js", "posthog-node", "posthog-python", "posthog-jvm"] as const;
export type PosthogDriverName = (typeof POSTHOG_DRIVERS)[number];

export interface PosthogDriverOptions {
  /** The gate's URL (`http://127.0.0.1:<port>`), the SDK's api_host. */
  host: string;
  /** The project's public key (PostHog's project token). */
  key: string;
  release: string;
  environment: string;
  distinctId: string;
  event: string;
  /** A flag to read for `distinctId` by remote evaluation (`/flags`); `flag` in the result is null without it. */
  flag?: string;
  tmp: string;
  timeoutMs?: number;
}

/** The release and environment as event properties: the gate reads `$release` / `release` and `environment`. */
const phProps = (o: Pick<PosthogDriverOptions, "release" | "environment">) => ({ $release: o.release, release: o.release, environment: o.environment });

const phEnv = (o: PosthogDriverOptions): Record<string, string> => ({
  HOST: o.host, KEY: o.key, RELEASE: o.release, ENVIRONMENT: o.environment, DISTINCT_ID: o.distinctId, EVENT: o.event, FLAG: o.flag ?? "",
});

async function phSubprocess(cmd: string[], env: Record<string, string>, o: { tmp: string; timeoutMs?: number }): Promise<DriverResult> {
  const r = await runProcess(cmd, { cwd: APP, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TMPDIR: o.tmp, ...env }, timeoutMs: o.timeoutMs ?? 180_000 });
  const out = lastJson(r.stdout);
  if (r.timedOut) return { status: "fail", reason: `timed out after ${o.timeoutMs ?? 180_000} ms: ${tail(r.stderr)}`, ms: r.ms };
  if (r.code !== 0 || !out?.["ok"]) return { status: "fail", reason: `exit ${r.code}: ${String(out?.["error"] ?? "")} ${tail(r.stderr || r.stdout)}`.trim(), ms: r.ms };
  return { status: "ok", out, ms: r.ms };
}

const uvEnv = (tmp: string) => ({ UV_CACHE_DIR: join(tmp, "uv-cache"), PYTHONDONTWRITEBYTECODE: "1" });
const uvCmd = () => ["uv", "run", "--quiet", "--no-project", "--with", `posthog==${PINS_P2.posthogPython}`, "python", join(DRIVERS, "posthog-python/driver.py")];

/** The JVM core's jars from Maven Central, each checked against its pinned SHA-256; cached under `tmp`. */
async function posthogJvmJars(tmp: string): Promise<string[] | DriverResult> {
  const dir = join(tmp, "drivers/posthog-jvm");
  mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  for (const { path, sha256 } of PINS_P2.posthogJvm) {
    const jar = join(dir, path.slice(path.lastIndexOf("/") + 1));
    const ok = () => existsSync(jar) && createHash("sha256").update(readFileSync(jar)).digest("hex") === sha256;
    if (!ok()) {
      const url = `https://repo1.maven.org/maven2/${path}`;
      try {
        const res = await fetch(url);
        if (!res.ok) return { status: "skip", reason: `download ${url}: HTTP ${res.status}` };
        writeFileSync(jar, new Uint8Array(await res.arrayBuffer()));
      } catch (e) {
        return { status: "skip", reason: `download ${url}: ${(e as Error).message}` };
      }
      if (!ok()) return { status: "skip", reason: `${url}: SHA-256 differs from the pinned one` };
    }
    out.push(jar);
  }
  return out;
}

/** One PostHog SDK capturing `event` and reading `flag` (remote) through the gate. out: {ok, sdk, version, flag}. */
export async function runPosthogDriver(name: PosthogDriverName, o: PosthogDriverOptions): Promise<DriverResult> {
  switch (name) {
    case "posthog-node": {
      const t0 = performance.now();
      try {
        const { PostHog } = await import("posthog-node");
        const client = new PostHog(o.key, { host: o.host, flushAt: 1, flushInterval: 0, sendFeatureFlagEvent: false });
        client.capture({ distinctId: o.distinctId, event: o.event, properties: phProps(o) });
        const flag = o.flag ? ((await client.getFeatureFlag(o.flag, o.distinctId, { sendFeatureFlagEvents: false })) ?? null) : null;
        await client.shutdown(o.timeoutMs ?? 10_000);
        const version = (JSON.parse(readFileSync(join(APP, "node_modules/posthog-node/package.json"), "utf8")) as { version: string }).version;
        return { status: "ok", out: { ok: true, sdk: "posthog-node", version, flag }, ms: performance.now() - t0 };
      } catch (e) {
        return { status: "fail", reason: (e as Error).message.slice(0, 400), ms: performance.now() - t0 };
      }
    }
    case "posthog-python": {
      const m = missing("uv");
      if (m) return m;
      return phSubprocess(uvCmd(), { ...uvEnv(o.tmp), ...phEnv(o), MODE: "capture" }, o);
    }
    case "posthog-jvm": {
      const m = missing("java");
      if (m) return m;
      const jars = await posthogJvmJars(o.tmp);
      if (!Array.isArray(jars)) return jars;
      const storage = join(o.tmp, "drivers/posthog-jvm", `store-${process.pid}-${Date.now()}`);
      mkdirSync(storage, { recursive: true });
      try {
        return await phSubprocess(["java", "-cp", jars.join(":"), join(DRIVERS, "posthog-jvm/Driver.java")], { ...phEnv(o), STORAGE: storage }, o);
      } finally {
        (await import("node:fs")).rmSync(storage, { recursive: true, force: true });
      }
    }
    case "posthog-js":
      return chromiumPage("posthog-browser", "DRIVER", { key: o.key, host: o.host, release: o.release, environment: o.environment, distinctId: o.distinctId, event: o.event, ...(o.flag ? { flag: o.flag } : {}) }, o);
  }
}

/**
 * P3 step 0's v0 refusal probe: posthog-js (Chromium) or posthog-python sends `count` events (`seq` 0…, `blob` random
 * characters each) through its own queue and sender, with its defaults (`flushAt` makes posthog-python send them in
 * one batch). The gate side records what arrived; this only drives the SDK until it settles.
 */
export async function runPosthogBurst(name: "posthog-js" | "posthog-python", o: Omit<PosthogDriverOptions, "flag"> & { count: number; blob: number; flushAt?: number; settleMs?: number }): Promise<DriverResult> {
  if (name === "posthog-js") {
    return chromiumPage("posthog-browser", "DRIVER", { key: o.key, host: o.host, release: o.release, environment: o.environment, distinctId: o.distinctId, event: o.event, burst: { count: o.count, blob: o.blob, settleMs: o.settleMs ?? 8_000 } }, { ...o, timeoutMs: o.timeoutMs ?? 120_000 });
  }
  const m = missing("uv");
  if (m) return m;
  return phSubprocess(uvCmd(), { ...uvEnv(o.tmp), ...phEnv(o), MODE: "burst", COUNT: String(o.count), BLOB: String(o.blob), ...(o.flushAt ? { FLUSH_AT: String(o.flushAt) } : {}) }, o);
}

export type ParityResult = { status: "ok"; values: Record<string, (boolean | string | null)[]>; ms: number } | { status: "skip"; reason: string } | { status: "fail"; reason: string; ms: number };

/**
 * B13's hash oracle: the SDK loads the project's flag definitions from the gate's local-evaluation route (`flagsSecret`
 * as its personal API key, `key` as the project token) and evaluates every id for every flag locally only. Values in id
 * order; a value the SDK could not compute locally is null (posthog-python's None, posthog-node's undefined): a mismatch.
 */
export async function posthogParity(name: "posthog-node" | "posthog-python", o: { host: string; key: string; flagsSecret: string; ids: string[]; flags: string[]; tmp: string; timeoutMs?: number }): Promise<ParityResult> {
  const t0 = performance.now();
  if (name === "posthog-node") {
    try {
      const { PostHog } = await import("posthog-node");
      const client = new PostHog(o.key, { host: o.host, personalApiKey: o.flagsSecret, featureFlagsPollingInterval: 3_600_000, flushAt: 10_000, sendFeatureFlagEvent: false });
      try {
        if (!(await client.waitForLocalEvaluationReady(o.timeoutMs ?? 15_000))) return { status: "fail", reason: "posthog-node: local evaluation never became ready (definitions route)", ms: performance.now() - t0 };
        const values: Record<string, (boolean | string | null)[]> = Object.fromEntries(o.flags.map((f) => [f, []]));
        for (const id of o.ids) {
          const all = await client.getAllFlags(id, { onlyEvaluateLocally: true });
          for (const f of o.flags) values[f]!.push(all[f] ?? null);
        }
        return { status: "ok", values, ms: performance.now() - t0 };
      } finally {
        await client.shutdown(5_000);
      }
    } catch (e) {
      return { status: "fail", reason: (e as Error).message.slice(0, 400), ms: performance.now() - t0 };
    }
  }
  const m = missing("uv");
  if (m) return m as ParityResult;
  const dir = join(o.tmp, "drivers/posthog-python");
  mkdirSync(dir, { recursive: true });
  const ids = join(dir, `ids-${process.pid}-${Date.now()}.txt`);
  const outFile = `${ids}.out.json`;
  writeFileSync(ids, `${o.ids.join("\n")}\n`);
  try {
    const r = await phSubprocess(uvCmd(), { ...uvEnv(o.tmp), HOST: o.host, KEY: o.key, FLAGS_SECRET: o.flagsSecret, IDS: ids, FLAGS: o.flags.join(","), OUT: outFile, MODE: "parity" }, { tmp: o.tmp, timeoutMs: o.timeoutMs ?? 1_800_000 });
    if (r.status !== "ok") return r as ParityResult;
    const { values } = JSON.parse(readFileSync(outFile, "utf8")) as { values: Record<string, (boolean | string | null)[]> };
    return { status: "ok", values, ms: performance.now() - t0 };
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(ids, { force: true });
    rmSync(outFile, { force: true });
  }
}

export interface BrowserCheckOptions {
  mode: "feedback" | "flags";
  sdk: "mue" | "sentry";
  dsn: string;
  release: string;
  environment: string;
  message: string;
  feedback?: { message: string; name?: string; email?: string; url?: string; tags?: Record<string, string> };
  flags?: Record<string, boolean>;
  distinctId?: string;
  tmp: string;
  timeoutMs?: number;
}

/**
 * B15 (`feedback`: @mue/telemetry or @sentry/browser capture an error and send headless feedback for its event id; out:
 * eventId, feedbackId, mutations + mutation_summary, styles/stylesheets before and after) and B13 (`flags`,
 * @sentry/browser's featureFlagsIntegration with the flags given and `user.id = distinctId`; out: eventId) in Chromium.
 */
export function browserCheck(o: BrowserCheckOptions): Promise<DriverResult> {
  const { tmp: _t, timeoutMs: _m, ...config } = o;
  return chromiumPage("feedback-browser", "CHECK", config, o);
}

const p2Bundles = new Map<string, Promise<string | DriverResult>>();

/** `drivers/<dir>/entry.ts` bundled for the browser once per process. */
function p2Bundle(dir: string, tmp: string): Promise<string | DriverResult> {
  let b = p2Bundles.get(dir);
  if (!b) {
    b = (async () => {
      const r = await Bun.build({ entrypoints: [join(DRIVERS, dir, "entry.ts")], outdir: join(tmp, "drivers", dir), target: "browser", format: "iife", minify: false });
      if (!r.success) return { status: "skip", reason: `Bun.build ${dir} failed: ${r.logs.map(String).join("; ").slice(0, 400)}` } as DriverResult;
      return await r.outputs[0]!.text();
    })();
    p2Bundles.set(dir, b);
  }
  return b;
}

/** A page on 127.0.0.1 with `window[global] = config` and the bundle; the result is `window[global + "_DONE"]`. */
async function chromiumPage(dir: string, global: "DRIVER" | "CHECK", config: Record<string, unknown>, o: { tmp: string; timeoutMs?: number }): Promise<DriverResult> {
  if (!existsSync(CHROMIUM)) return { status: "skip", reason: `no Chromium at ${CHROMIUM}` };
  let pw: typeof import("playwright-core");
  try {
    pw = await import("playwright-core");
  } catch (e) {
    return { status: "skip", reason: `playwright-core is not resolvable: ${(e as Error).message}` };
  }
  const js = await p2Bundle(dir, o.tmp);
  if (typeof js !== "string") return js;
  const html = `<!doctype html><meta charset="utf-8"><title>${dir}</title><script>window.${global}=${JSON.stringify(config).replace(/</g, "\\u003c")}</script><script src="/entry.js"></script>`;
  const page = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: (r) => (new URL(r.url).pathname === "/entry.js" ? new Response(js, { headers: { "content-type": "text/javascript" } }) : new Response(html, { headers: { "content-type": "text/html" } })),
  });
  const t0 = performance.now();
  const browser = await pw.chromium.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage();
    const errors: string[] = [];
    p.on("pageerror", (e) => errors.push(String(e)));
    await p.goto(`http://127.0.0.1:${page.port}/`);
    const done = await p.waitForFunction((g) => (window as unknown as Record<string, unknown>)[`${g}_DONE`], global, { timeout: o.timeoutMs ?? 45_000 }).then((h) => h.jsonValue() as Promise<Record<string, unknown>>);
    const ms = performance.now() - t0;
    if (!done["ok"]) return { status: "fail", reason: `page: ${String(done["error"] ?? JSON.stringify(done).slice(0, 400))} ${errors.join("; ")}`.trim(), ms };
    return { status: "ok", out: done, ms };
  } catch (e) {
    return { status: "fail", reason: (e as Error).message.slice(0, 400), ms: performance.now() - t0 };
  } finally {
    await browser.close();
    void page.stop(true);
  }
}

// ---- P2: the analytics corpus (B11, B12, B16), the hour/day clock (B12c, B14) and the route injector (B14) --------------

/** One analytics event as an app sends it (PostHog's shape). */
export interface CorpusEvent { event: string; distinct_id: string; timestamp: string; properties: Record<string, unknown>; $set?: Record<string, unknown> }
export interface AnalyticsCorpus {
  events: CorpusEvent[];
  /** The seeded secrets (values from scrub-corpus.json), one per place, each in one event. */
  secrets: { id: string; value: string; place: string; event: number }[];
}

/** Where B11/B16 hide secrets in analytics: ten places, each the way an app would put it there. */
const SEEDED_PLACES: { place: string; id: string; put: (e: CorpusEvent, v: string) => void }[] = [
  { place: "url_query", id: "s13", put: (e, v) => void (e.properties["$current_url"] = `https://shop.example/account/reset?token=${v}&step=2`) },
  { place: "referrer_query", id: "s10", put: (e, v) => void (e.properties["$referrer"] = `https://auth.example/callback?state=x1&access_token=${v}`) },
  { place: "email_prop", id: "s03", put: (e, v) => void (e.properties["contact"] = v) },
  { place: "card_prop", id: "s04", put: (e, v) => void (e.properties["payment"] = { method: "card", card_number: v }) },
  { place: "nested_password", id: "s11", put: (e, v) => void (e.properties["form"] = { name: "login", fields: { username: "ann", password: v } }) },
  { place: "api_key_prop", id: "s14", put: (e, v) => void (e.properties["api_key"] = v) },
  { place: "set_email", id: "s30", put: (e, v) => void (e.$set = { email: v, plan: "pro" }) },
  { place: "aws_key_in_text", id: "s02", put: (e, v) => void (e.properties["note"] = `deployed with ${v} from the CI runner`) },
  { place: "auth_header", id: "s17", put: (e, v) => void (e.properties["request_headers"] = { Accept: "application/json", Authorization: `Bearer ${v}` }) },
  { place: "distinct_id_email", id: "s40", put: (e, v) => void (e.distinct_id = v) },
];

/**
 * B11's 40-event analytics corpus (fixed seed): realistic posthog-js `$` properties, 2–4 KB of JSON each, flag
 * exposures and `$feature/<key>` properties among them, and the seeded secrets in ten places (scrub-corpus.json's
 * values). Same seed, same corpus; each send gives its events fresh uuids.
 */
export function analyticsCorpus(seed = 0x5eed2): AnalyticsCorpus {
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
  const uuidish = () => `${hex(8)}-${hex(4)}-7${hex(3)}-8${hex(3)}-${hex(12)}`;
  const names = ["$pageview", "$pageview", "$pageview", "$pageleave", "$autocapture", "search", "signup_started", "signup_completed", "checkout_started", "checkout_completed", "$feature_flag_called", "$rageclick"] as const;
  const paths = ["/", "/pricing", "/docs/getting-started", "/account", "/cart", "/checkout", "/products/espresso-machine", "/blog/2026/release-notes"] as const;
  const browsers = [["Chrome", "131.0.6778.86", "Mac OS X", "15.1.0"], ["Firefox", "133.0", "Windows", "10.0"], ["Safari", "18.1.1", "iOS", "18.1.1"], ["Chrome", "131.0.6778.81", "Android", "15"]] as const;
  const secrets = JSON.parse(readFileSync(SCRUB_CORPUS, "utf8")) as { secrets: { id: string; value: string }[] };
  const events: CorpusEvent[] = [];
  const t0 = Date.UTC(2026, 11, 1, 9, 0, 0);
  for (let i = 0; i < 40; i++) {
    const [browser, bv, os, osv] = pick(browsers);
    const path = pick(paths);
    const session = uuidish();
    const event = names[i % names.length]!;
    const props: Record<string, unknown> = {
      $os: os, $os_version: osv, $browser: browser, $browser_version: bv, $device_type: os === "iOS" || os === "Android" ? "Mobile" : "Desktop",
      $current_url: `https://shop.example${path}?utm_source=newsletter&utm_campaign=winter`, $host: "shop.example", $pathname: path,
      $raw_user_agent: `Mozilla/5.0 (${os} ${osv}) AppleWebKit/537.36 (KHTML, like Gecko) ${browser}/${bv} Safari/537.36`,
      $browser_language: pick(["en-US", "fr-CA", "de-DE"]), $screen_height: 1080, $screen_width: 1920, $viewport_height: 961, $viewport_width: 1680,
      $lib: "web", $lib_version: "1.458.1", $insert_id: hex(16), $time: (t0 + i * 7_000) / 1000, $device_id: uuidish(), $session_id: session, $window_id: uuidish(), $pageview_id: uuidish(),
      $referrer: "$direct", $referring_domain: "$direct", $is_identified: i % 3 === 0, $process_person_profile: true, release: "shop@2.3.0", environment: "production",
      "$feature/new-checkout": i % 2 === 0 ? "variant-a" : false, $active_feature_flags: i % 2 === 0 ? ["new-checkout", "dark-mode"] : ["dark-mode"],
    };
    if (event === "$feature_flag_called") Object.assign(props, { $feature_flag: "new-checkout", $feature_flag_response: i % 2 === 0 ? "variant-a" : false });
    const e: CorpusEvent = { event, distinct_id: `user_${hex(12)}`, timestamp: new Date(t0 + i * 7_000).toISOString(), properties: props };
    // Padding to 2–4 KB: what a shop's events carry (cart lines), never secrets.
    const target = 2048 + Math.floor(rnd() * 1900);
    const items: Record<string, unknown>[] = [];
    props["cart"] = items;
    while (JSON.stringify(e).length < target) items.push({ sku: `SKU-${hex(6)}`, name: pick(["Espresso machine", "Grinder", "Beans 1 kg", "Milk jug", "Descaler"]), price: Math.round(rnd() * 50000) / 100, qty: 1 + Math.floor(rnd() * 3), category: pick(["machines", "coffee", "accessories"]) });
    events.push(e);
  }
  const placed: AnalyticsCorpus["secrets"] = [];
  SEEDED_PLACES.forEach((p, k) => {
    const value = secrets.secrets.find((x) => x.id === p.id)!.value;
    const at = 3 + k * 4;
    p.put(events[at]!, value);
    placed.push({ id: p.id, value, place: p.place, event: at });
  });
  return { events, secrets: placed };
}

/** A corpus event with a fresh uuid (PostHog shape), the release/environment properties set when given. */
export function phEventOf(e: CorpusEvent, o: { release?: string; environment?: string; event?: string } = {}): Record<string, unknown> {
  const properties = { ...e.properties, ...(o.release ? { release: o.release } : {}), ...(o.environment ? { environment: o.environment } : {}) };
  return { event: o.event ?? e.event, distinct_id: e.distinct_id, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), properties, ...(e.$set ? { $set: e.$set } : {}) };
}

/** The same as `@mue/telemetry` sends it on capture v1: its `$lib`, release / environment as `$release` / `$environment`, `$set` as a property. */
export function mueEventOf(e: CorpusEvent, o: { release?: string; environment?: string } = {}): Record<string, unknown> {
  const properties = { ...e.properties, $lib: "mue-telemetry", ...(o.release ? { $release: o.release } : {}), ...(o.environment ? { $environment: o.environment } : {}), ...(e.$set ? { $set: e.$set } : {}) };
  return { event: e.event, uuid: crypto.randomUUID(), distinct_id: e.distinct_id, timestamp: new Date().toISOString(), properties };
}

/**
 * The hour/day clock. Mue's minute, hour and day buckets are Postgres `now()` and its leader judges "the last 5 complete
 * minutes against the 24 h before", so a smoke-scale test ages rows instead of waiting (full scale runs in real time):
 * metric minutes and metric issues' `last_seen` move back; partitions are made for past days; synthetic events are spread
 * over days (B12c).
 */
export function hourDayClock(tsql: Sql) {
  const DAY = 86_400_000;
  return {
    /** A project's metric minutes (optionally one release's) move `minutes` back. */
    ageMetrics: (projectId: string, minutes: number, release?: string) => release === undefined
      ? tsql`update telemetry.metrics_minute set minute = minute - make_interval(mins => ${minutes}) where project_id = ${projectId}`
      : tsql`update telemetry.metrics_minute set minute = minute - make_interval(mins => ${minutes}) where project_id = ${projectId} and release = ${release}`,
    /** A project's metric issues were last seen `minutes` earlier (the leader resolves one quiet for 15 minutes). */
    ageMetricIssues: (projectId: string, minutes: number) =>
      tsql`update telemetry.error_issues set last_seen = last_seen - make_interval(mins => ${minutes}) where project_id = ${projectId} and kind = 'metric'`,
    /** Daily partitions of a partitioned telemetry table for the `days` before today and today. */
    async ensureDays(parent: "analytics_events" | "metrics_minute" | "error_events", days: number) {
      for (let d = -days; d <= 0; d++) await tsql`select telemetry.ensure_day_partition(${parent}, (now() at time zone 'UTC')::date + ${d}::int)`;
    },
    /** The i-th of n timestamps spread evenly over the `days` before `now` (ms). */
    spread: (i: number, n: number, days: number, now = Date.now()) => now - days * DAY + Math.floor(((i + 0.5) * days * DAY) / n),
  };
}

/**
 * B14's slow/5xx route injector, bench-only (never production code): two routes, `GET /v1/bench/slow` (does `work`, then
 * sleeps `slowMs`) and `GET /v1/bench/flaky` (`okMs`, and every `failEvery`-th request answers 500). `faults` is changed
 * between releases. Registered on a Hono app after the self-metrics middleware (`hono`), or served as a plain fetch
 * handler for a client app (`handler`).
 */
export interface RouteFaults { slowMs: number; okMs: number; failEvery: number }
export function routeInjector(faults: RouteFaults, work?: () => Promise<unknown>) {
  let n = 0;
  const slow = async () => {
    if (work) await work();
    await Bun.sleep(faults.slowMs);
    return Response.json({ ok: true });
  };
  const flaky = async () => {
    if (work) await work();
    await Bun.sleep(faults.okMs);
    n++;
    return faults.failEvery > 0 && n % faults.failEvery === 0 ? Response.json({ ok: false }, { status: 500 }) : Response.json({ ok: true });
  };
  return {
    faults,
    set(f: Partial<RouteFaults>) {
      Object.assign(faults, f);
      n = 0;
    },
    paths: ["/v1/bench/slow", "/v1/bench/flaky"] as const,
    hono(app: { get(path: string, h: () => Promise<Response>): unknown }) {
      app.get("/v1/bench/slow", slow);
      app.get("/v1/bench/flaky", flaky);
    },
    async handler(req: Request): Promise<Response> {
      const p = new URL(req.url).pathname;
      return p === "/v1/bench/slow" ? slow() : p === "/v1/bench/flaky" ? flaky() : new Response("not found", { status: 404 });
    },
  };
}
