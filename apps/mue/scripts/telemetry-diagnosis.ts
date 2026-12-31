// B22 · the agent-diagnosis experiment (plan telemetry-p3 "B22", hypothesis H-P3-1), called by the bench's B22 section.
//
// Pipeline, once per bug (cached in `<cache>/p3-b22-issues/<bug>.json`): the bug's workspace → `bun build.ts`
// (minified, external map, hashed name) → `mue telemetry sourcemaps upload` (the CLI, as CI would) → the bundle served
// with `@mue/telemetry` (global handlers on, a user so the gate stamps the project's flags) in Chromium → the trigger,
// each step a breadcrumb → the error through the Bun gate into a throwaway Mue → an issue and its thread. The three arm
// views are cut from Mue's own output: arm 3 is the thread body the emitter wrote; arms 1 and 2 are `errors show
// --json` cut to the shared fields (exception type and value, the frames, the platform), raw and symbolicated.
//
// Runs: `claude -p --model claude-sonnet-5-5 --output-format json --max-turns 30`, tools Read, Grep, Glob, Edit, Bash,
// 10 minutes, in a fresh copy of the bug's workspace (no `.git`, no hidden test, no ground truth); one fixed prompt;
// (bug, arm, run) shuffled by a fixed seed, 3 at a time. Scoring is automatic: the answer's JSON line against the ground
// truth (diagnosis), the hidden and visible tests in the agent's workspace after the run (fix, run by this harness).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch, buildBundle, hygiene, installHiddenTest, listBugs, prepareWorkspace, runTests, runTrigger, indexHtml, type Bug } from "../test/fixtures/telemetry/diagnosis/lib.ts";
import { CHROMIUM } from "../test/telemetry-mock.ts";

export const MODEL = "claude-sonnet-5-5";
export const ARMS = ["arm1_raw", "arm2_symbolicated", "arm3_thread"] as const;
export type Arm = (typeof ARMS)[number];

export interface MueLike {
  url: string;
  token: string;
  sql: import("../src/server/db.ts").Sql;
  api(method: string, path: string, body?: unknown, token?: string): Promise<any>;
  apply(files: Record<string, string | null>): Promise<void>;
  project(slug: string, o?: { channel?: string; policy?: string; gateHost?: string }): Promise<{ num: number; key: string; id: string }>;
}
export interface GateLike { url: string; host: string }

/** One bug's three views, cut from Mue's output, and what the pipeline saw. */
export interface Views {
  bug: string;
  issue: string;
  sym_status: string | null;
  arms: Record<Arm, string>;
  /** The innermost in-app frame Mue stored, raw and symbolicated (B19 reads these). */
  inner: { raw: { filename?: string; lineno?: number; colno?: number; function?: string } | null; sym: { filename?: string; lineno?: number; function?: string } | null };
  flags: Record<string, unknown> | null;
}

/** With `env`, a path and a temp dir only: a host's own `MUE_CLAIM_TOKEN_FILE` would win over the bench's `MUE_TOKEN`. */
const sh = (cmd: string[], cwd: string, env: Record<string, string>) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { PATH: process.env["PATH"] ?? "", TMPDIR: process.env["TMPDIR"] ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

/** `@mue/telemetry` as one browser script exposing `MueTelemetry.init`. */
async function sdkScript(dir: string): Promise<string> {
  const entry = join(dir, "sdk-entry.ts");
  writeFileSync(entry, `import { init } from ${JSON.stringify(join(import.meta.dir, "../src/sdk/telemetry.ts"))};\n(globalThis as any).MueTelemetry = { init };\n`);
  const r = await Bun.build({ entrypoints: [entry], target: "browser", minify: true, format: "iife" });
  if (!r.success) throw new Error(`sdk build: ${r.logs.join("\n")}`);
  return r.outputs[0]!.text();
}

const frameLine = (f: { function?: string; filename?: string; abs_path?: string; lineno?: number; colno?: number }) =>
  `  at ${f.function ?? "?"} (${f.filename ?? f.abs_path ?? "?"}${f.lineno ? `:${f.lineno}${f.colno ? `:${f.colno}` : ""}` : ""})`;

/** Arms 1 and 2: the same fields, differing only in how the frames are shown (raw vs symbolicated, no context). */
function cutView(show: any, symbolicated: boolean): string {
  const e = show.latest_event.payload;
  const lines: string[] = [];
  const values: any[] = e.exception?.values ?? [];
  for (let i = values.length - 1; i >= 0; i--) {
    const x = values[i];
    lines.push(`${x.type ?? "Error"}: ${x.value ?? ""}`);
    const sym = symbolicated ? show.latest_event.frames_sym?.[i]?.frames : null;
    const frames: any[] = sym && sym.length === (x.stacktrace?.frames?.length ?? 0) ? sym : (x.stacktrace?.frames ?? []);
    for (const f of [...frames].reverse().slice(0, 30)) lines.push(frameLine(f));
  }
  lines.push(`platform: ${e.platform}`);
  return lines.join("\n");
}

/**
 * What would leave the experiment nothing to measure, looked for before any agent runs: a hint an agent could read, or a
 * patch that does not make its hidden test fail, and that test only. Empty: none.
 */
export async function corpusProblems(bugs: Bug[], work: string): Promise<string[]> {
  const found = await Promise.all(bugs.map(async (bug) => {
    const dir = join(work, `check-${bug.id}`), out: string[] = [];
    prepareWorkspace(bug, dir, { hidden: true });
    if (!(await runTests(dir, "visible")).ok) out.push(`${bug.id}: a visible test fails with the patch`);
    if ((await runTests(dir, "hidden")).ok) out.push(`${bug.id}: the hidden test passes with the patch`);
    applyPatch(bug, dir, { reverse: true });
    if (!(await runTests(dir, "all")).ok) out.push(`${bug.id}: a test fails without the patch`);
    rmSync(dir, { recursive: true, force: true });
    return out;
  }));
  return [...hygiene(), ...found.flat()];
}

export interface DxProject { slug: string; release: string; num: number; key: string; id: string }

/**
 * One telemetry project per bug (so two bugs with the same message never share an issue), with the flags its trigger
 * needs defined in Mue (the gate stamps them on the error: arm 3 carries them). Made before the gate starts, so its
 * first config has them.
 */
export async function prepareProjects(mue: MueLike, bugs: Bug[], channel: string): Promise<Map<string, DxProject>> {
  const out = new Map<string, DxProject>();
  for (const bug of bugs) {
    const slug = `dx-${bug.id}`;
    const p = await mue.project(slug, { channel, policy: "gate_limits: { key: 100000, fingerprint: 100000 }\n" });
    for (const [key, on] of Object.entries(bug.flags)) await mue.api("POST", `/v1/telemetry/projects/${slug}/flags`, { key, rollout: on ? 100 : 0 });
    out.set(bug.id, { slug, release: `shopkit@${bug.id}`, ...p });
  }
  return out;
}

/** Builds, uploads and triggers each bug once, waits for its issue and thread, and writes the views to `cacheDir` (reused when present). */
export async function buildIssues(o: {
  mue: MueLike; gate: GateLike; bugs: Bug[]; projects: Map<string, DxProject>; work: string; cacheDir: string; log: (...a: unknown[]) => void; cli: string;
}): Promise<Views[]> {
  mkdirSync(o.cacheDir, { recursive: true });
  mkdirSync(o.work, { recursive: true });
  const todo = o.bugs.filter((b) => !existsSync(join(o.cacheDir, `${b.id}.json`)));
  if (todo.length) {
    let pw: typeof import("playwright-core");
    pw = await import("playwright-core");
    const sdk = await sdkScript(o.work);
    const browser = await pw.chromium.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox"] });
    try {
      for (const bug of todo) {
        o.log(`B22 pipeline ${bug.id}`);
        const p = o.projects.get(bug.id)!;
        const { slug, release } = p;
        const ws = join(o.work, `pipe-${bug.id}`);
        prepareWorkspace(bug, ws, { hidden: false });
        const b = buildBundle(ws);
        const sha = (await import("node:crypto")).createHash("sha1").update(readFileSync(b.jsPath)).digest("hex");
        await o.mue.api("POST", `/v1/telemetry/projects/${slug}/releases`, { version: release, sha, fixes: [] });
        const up = sh([process.execPath, o.cli, "telemetry", "sourcemaps", "upload", join(ws, "dist"), "--project", slug, "--release", release], ws, { MUE_SERVER: o.mue.url, MUE_TOKEN: o.mue.token, MUE_CONFIG_DIR: join(o.work, "cli-home"), HOME: join(o.work, "cli-home") });
        if (up.code !== 0) throw new Error(`upload ${bug.id}: ${up.out}${up.err}`);
        const dsn = `http://${p.key}@${o.gate.host}/${p.num}`;
        const head = `<script>${sdk}</script><script>window.__mue = MueTelemetry.init(${JSON.stringify({ dsn, release, environment: "production" })}); window.__mue.setUser({ id: "shopper-1" });</script>`;
        const html = indexHtml(b.name, bug.flags, head);
        const server = Bun.serve({
          port: 0, hostname: "127.0.0.1",
          fetch: (req) => {
            const path = new URL(req.url).pathname;
            if (path === "/" || path === "/index.html") return new Response(html, { headers: { "content-type": "text/html" } });
            if (path === `/${b.name}`) return new Response(Bun.file(b.jsPath), { headers: { "content-type": "text/javascript" } });
            return new Response("not found", { status: 404 });
          },
        });
        try {
          const page = await browser.newPage();
          await page.goto(`http://127.0.0.1:${server.port}/`);
          await page.waitForFunction(() => !!document.querySelector("#app")?.childElementCount, undefined, { timeout: 10_000 }).catch(() => {});
          await runTrigger(page, bug.trigger, (step) => page.evaluate((label) => (window as any).__mue.addBreadcrumb({ category: "ui.action", message: label, timestamp: Date.now() / 1000 }), step.label));
          await page.evaluate(() => (window as any).__mue.flush(10_000));
          await page.close();
        } finally {
          server.stop(true);
        }
        const issue = await waitIssue(o.mue, p.id);
        const show = await o.mue.api("GET", `/v1/telemetry/issues/${issue.id}`);
        const [msg] = await o.mue.sql<{ body: string }[]>`select body from messages where thread_id = ${issue.thread_id} order by created_at, id limit 1`;
        const rawFrames: any[] = show.latest_event.payload.exception?.values?.at(-1)?.stacktrace?.frames ?? [];
        const symFrames: any[] = show.latest_event.frames_sym?.at(-1)?.frames ?? [];
        const views: Views = {
          bug: bug.id, issue: issue.id, sym_status: show.latest_event.sym_status ?? null,
          arms: { arm1_raw: cutView(show, false), arm2_symbolicated: cutView(show, true), arm3_thread: msg?.body ?? "" },
          inner: { raw: rawFrames.findLast((f) => f.in_app !== false) ?? null, sym: symFrames.findLast((f) => f.mapped && f.in_app !== false) ?? null },
          flags: show.latest_event.flags ?? null,
        };
        writeFileSync(join(o.cacheDir, `${bug.id}.json`), `${JSON.stringify(views, null, 2)}\n`);
        rmSync(ws, { recursive: true, force: true });
      }
    } finally {
      await browser.close();
    }
  }
  return o.bugs.map((b) => JSON.parse(readFileSync(join(o.cacheDir, `${b.id}.json`), "utf8")) as Views);
}

async function waitIssue(mue: MueLike, projectId: string): Promise<{ id: string; thread_id: string }> {
  const end = Date.now() + 60_000;
  for (;;) {
    const [i] = await mue.sql<{ id: string; thread_id: string | null }[]>`select id, thread_id from telemetry.error_issues where project_id = ${projectId} order by first_seen limit 1`;
    if (i?.thread_id) return { id: i.id, thread_id: i.thread_id };
    if (Date.now() > end) throw new Error(`no issue with a thread in ${projectId} after 60 s${i ? ` (issue ${i.id}, no thread)` : ""}`);
    await Bun.sleep(500);
  }
}

// ---- the agent runs --------------------------------------------------------------------------------------------------

export const PROMPT = (view: string) =>
  `An error was reported from production.\n\n${view}\n\nFind the root cause and fix it in this repository. End your answer with one JSON line {"file":…,"function":…,"cause":…}.`;

export interface RunResult {
  bug: string;
  arm: Arm;
  run: number;
  order: number;
  diagnosis: boolean;
  file_only: boolean;
  fix: boolean;
  answer: { file?: string; function?: string; cause?: string } | null;
  turns: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  wall_s: number;
  error: string | null;
  /** How many times an `unscored` answer was retried before this one. */
  retries?: number;
}

/** A small seeded PRNG (mulberry32): the run order is fixed by the seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The answer's last JSON line naming a file. */
export function answerOf(text: string): RunResult["answer"] {
  const lines = text.split("\n").map((l) => l.trim().replace(/^`+|`+$/g, "")).filter((l) => l.startsWith("{") && l.includes('"file"'));
  for (const l of lines.reverse()) {
    try {
      const o = JSON.parse(l) as Record<string, unknown>;
      return { ...(typeof o["file"] === "string" ? { file: o["file"] } : {}), ...(typeof o["function"] === "string" ? { function: o["function"] } : {}), ...(typeof o["cause"] === "string" ? { cause: o["cause"] } : {}) };
    } catch {
      // the next one
    }
  }
  return null;
}

/**
 * Diagnosis: the file path-suffix-matches the truth and the function matches (case-insensitive, `Class.` stripped, and
 * a trailing parenthetical dropped as the file's `:line` is: `setQty (line-quantity update, cart.ts:43)` is `setQty`).
 */
function scoreDiagnosis(truth: Bug["truth"], a: RunResult["answer"]): { diagnosis: boolean; file_only: boolean } {
  if (!a?.file) return { diagnosis: false, file_only: false };
  const f = a.file.replace(/\\/g, "/").replace(/^\.\//, "").replace(/:\d+(:\d+)?$/, "");
  const fileOk = f === truth.file || f.endsWith(`/${truth.file}`) || truth.file.endsWith(`/${f}`);
  const fn = (a.function ?? "").trim().replace(/\s*\([^()]*\)$/, "").split(".").pop()!.toLowerCase();
  const fnOk = fn === truth.function.toLowerCase();
  return { diagnosis: fileOk && fnOk, file_only: fileOk && !fnOk };
}

/** How long past the SIGKILL the harness waits for a run's output and exit. */
const WAIT_GRACE_MS = 30_000;
/** Runs that end in an error after at most one turn (an account limit, an outage) are retried, not scored wrong. */
const RETRIES = 3;
const RETRY_WAIT_MS = 120_000;
/** A run that never reached the task: an error after at most one turn. It is retried, and never scored. */
const unscored = (r: Pick<RunResult, "error" | "turns">): boolean => !!r.error && (r.turns ?? 0) <= 1;

async function oneRun(o: { bug: Bug; arm: Arm; run: number; order: number; view: string; work: string; timeoutMs: number; maxTurns: number }): Promise<RunResult> {
  const ws = join(o.work, `run-${o.bug.id}-${o.arm}-${o.run}`);
  prepareWorkspace(o.bug, ws, { hidden: false });
  const t = performance.now();
  const base = { bug: o.bug.id, arm: o.arm, run: o.run, order: o.order };
  let out = "";
  let error: string | null = null;
  const proc = Bun.spawn(["claude", "-p", PROMPT(o.view), "--model", MODEL, "--output-format", "json", "--max-turns", String(o.maxTurns), "--allowedTools", "Read,Grep,Glob,Edit,Bash", "--setting-sources", "project", "--strict-mcp-config"], {
    cwd: ws, env: { ...process.env, TMPDIR: process.env["TMPDIR"] ?? "" } as Record<string, string>, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), o.timeoutMs);
  // A deadline on the whole wait: a zombie child whose `exited` never resolves after the SIGKILL (P3 mock, run 13) ends
  // this run as an error instead of hanging the section.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const [so, se, code] = await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      new Promise<never>((_, no) => (deadline = setTimeout(() => no(new Error(`no exit ${o.timeoutMs + WAIT_GRACE_MS} ms after start`)), o.timeoutMs + WAIT_GRACE_MS))),
    ]);
    out = so;
    if (code !== 0 && !so.trim()) error = `claude exited ${code}: ${se.slice(-300)}`;
  } catch (e) {
    error = `harness deadline: ${(e as Error).message}`;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
  }
  let j: any = null;
  try {
    j = JSON.parse(out);
  } catch {
    error ??= `no JSON output (${out.slice(0, 200)})`;
  }
  const answer = j ? answerOf(String(j.result ?? "")) : null;
  const { diagnosis, file_only } = scoreDiagnosis(o.bug.truth, answer);
  // The fix, judged by this harness: the hidden test and the visible tests in the agent's workspace.
  installHiddenTest(o.bug, ws);
  const fix = (await runTests(ws, "all")).ok;
  rmSync(ws, { recursive: true, force: true });
  const u = j?.usage ?? {};
  return {
    ...base, diagnosis, file_only, fix, answer,
    turns: j?.num_turns ?? null, input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null, cache_read_tokens: u.cache_read_input_tokens ?? null,
    cache_creation_tokens: u.cache_creation_input_tokens ?? null, cost_usd: j?.total_cost_usd ?? null, wall_s: Math.round((performance.now() - t) / 100) / 10,
    error: error ?? (j?.is_error ? String(j.subtype ?? "error") : null),
  };
}

/** Every (bug, arm, run), shuffled by `seed`, `concurrency` at a time; results appended to `resultsFile` as they land. */
export async function runAgents(o: { bugs: Bug[]; views: Views[]; runs: number; seed: number; concurrency: number; work: string; resultsFile: string; log: (...a: unknown[]) => void; timeoutMs?: number; maxTurns?: number; retryWaitMs?: number }): Promise<RunResult[]> {
  const jobs = o.bugs.flatMap((bug) => ARMS.flatMap((arm) => Array.from({ length: o.runs }, (_, run) => ({ bug, arm, run }))));
  const r = rng(o.seed);
  for (let i = jobs.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [jobs[i], jobs[j]] = [jobs[j]!, jobs[i]!];
  }
  const results: RunResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const order = next++;
      const job = jobs[order]!;
      const view = o.views.find((v) => v.bug === job.bug.id)!.arms[job.arm];
      o.log(`B22 run ${order + 1}/${jobs.length}: ${job.bug.id} ${job.arm} #${job.run}`);
      let res = await oneRun({ ...job, order, view, work: o.work, timeoutMs: o.timeoutMs ?? 600_000, maxTurns: o.maxTurns ?? 30 });
      for (let t = 1; t <= RETRIES && unscored(res); t++) {
        o.log(`B22 run ${order + 1}: ${res.error} after ${res.turns ?? 0} turn(s): retry ${t} of ${RETRIES} in ${(o.retryWaitMs ?? RETRY_WAIT_MS) / 1000} s`);
        await Bun.sleep(o.retryWaitMs ?? RETRY_WAIT_MS);
        res = { ...(await oneRun({ ...job, order, view, work: o.work, timeoutMs: o.timeoutMs ?? 600_000, maxTurns: o.maxTurns ?? 30 })), retries: t };
      }
      results.push(res);
      writeFileSync(o.resultsFile, `${JSON.stringify(results, null, 1)}\n`);
    }
  };
  await Promise.all(Array.from({ length: o.concurrency }, worker));
  return results.sort((a, b) => a.order - b.order);
}

// ---- statistics ------------------------------------------------------------------------------------------------------

function binom(n: number, k: number): number {
  let c = 1;
  for (let i = 0; i < k; i++) c = (c * (n - i)) / (i + 1);
  return c;
}
/** Two-sided exact binomial (sign / McNemar) p for `b` against `c` discordant results. */
export function exactTwoSided(b: number, c: number): number {
  const n = b + c;
  if (!n) return 1;
  let p = 0;
  for (let k = 0; k <= Math.min(b, c); k++) p += binom(n, k) * 0.5 ** n;
  return Math.min(1, 2 * p);
}
/** Wilson 95 % interval for k of n. */
export function wilson(k: number, n: number): [number, number] | null {
  if (!n) return null;
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.round((c - h) * 1000) / 1000, Math.round((c + h) * 1000) / 1000];
}

/**
 * Per arm rates, tokens and turns; each arm against arm 1 by McNemar (bug × run pairs) and a sign test across bugs. Runs
 * still `unscored` after their retries are left out and counted apart.
 */
export function analyse(all: RunResult[], bugs: Bug[], seed = 1): Record<string, unknown> {
  const results = all.filter((r) => !unscored(r));
  const per = (arm: Arm) => results.filter((r) => r.arm === arm);
  const mean = (xs: (number | null)[], d = 1) => {
    const v = xs.filter((x): x is number => typeof x === "number");
    return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10 ** d) / 10 ** d : null;
  };
  const strata = [...new Set(bugs.map((b) => b.truth.stratum))];
  const arms = Object.fromEntries(ARMS.map((arm) => {
    const rs = per(arm);
    const n = rs.length;
    const d = rs.filter((r) => r.diagnosis).length;
    const f = rs.filter((r) => r.fix).length;
    return [arm, {
      runs: n, diagnosis: d, diagnosis_rate: n ? d / n : null, diagnosis_ci: wilson(d, n), file_only: rs.filter((r) => r.file_only).length,
      fix: f, fix_rate: n ? f / n : null, fix_ci: wilson(f, n), errors: rs.filter((r) => r.error).length,
      mean_turns: mean(rs.map((r) => r.turns)), mean_output_tokens: mean(rs.map((r) => r.output_tokens)), mean_input_tokens: mean(rs.map((r) => (r.input_tokens ?? 0) + (r.cache_read_tokens ?? 0) + (r.cache_creation_tokens ?? 0))),
      mean_cost_usd: mean(rs.map((r) => r.cost_usd), 4), mean_wall_s: mean(rs.map((r) => r.wall_s)),
      by_stratum: Object.fromEntries(strata.map((s) => {
        const x = rs.filter((r) => bugs.find((b) => b.id === r.bug)?.truth.stratum === s);
        return [s, { runs: x.length, diagnosis: x.filter((r) => r.diagnosis).length, fix: x.filter((r) => r.fix).length }];
      })),
    }];
  }));
  const r = rng(seed);
  const compare = (arm: Arm, key: "diagnosis" | "fix") => {
    const pairs = results.filter((x) => x.arm === arm).map((x) => [x, results.find((y) => y.arm === "arm1_raw" && y.bug === x.bug && y.run === x.run)] as const).filter(([, y]) => y);
    const b = pairs.filter(([x, y]) => x[key] && !y![key]).length;
    const c = pairs.filter(([x, y]) => !x[key] && y![key]).length;
    // Sign test across bugs: each bug's successes over its runs, this arm against arm 1.
    const byBug = bugs.map((bug) => {
      const s = (a: Arm) => results.filter((x) => x.arm === a && x.bug === bug.id && x[key]).length;
      return s(arm) - s("arm1_raw");
    });
    // Paired bootstrap over bugs (the unit that does not repeat) for the rate difference.
    const diffs: number[] = [];
    const rate = (ids: string[], a: Arm) => {
      const xs = ids.flatMap((id) => results.filter((x) => x.arm === a && x.bug === id));
      return xs.length ? xs.filter((x) => x[key]).length / xs.length : 0;
    };
    for (let i = 0; i < 2000; i++) {
      const ids = bugs.map(() => bugs[Math.floor(r() * bugs.length)]!.id);
      diffs.push(rate(ids, arm) - rate(ids, "arm1_raw"));
    }
    diffs.sort((x, y) => x - y);
    return {
      mcnemar: { better: b, worse: c, p: exactTwoSided(b, c) },
      sign: { better: byBug.filter((x) => x > 0).length, worse: byBug.filter((x) => x < 0).length, ties: byBug.filter((x) => x === 0).length, p: exactTwoSided(byBug.filter((x) => x > 0).length, byBug.filter((x) => x < 0).length) },
      diff: rate(bugs.map((b2) => b2.id), arm) - rate(bugs.map((b2) => b2.id), "arm1_raw"),
      diff_ci95: [Math.round(diffs[50]! * 1000) / 1000, Math.round(diffs[1949]! * 1000) / 1000],
    };
  };
  const vs = Object.fromEntries((["arm2_symbolicated", "arm3_thread"] as const).map((a) => [a, { diagnosis: compare(a, "diagnosis"), fix: compare(a, "fix") }]));
  const beats = Object.values(vs).some((v) => (v.diagnosis.mcnemar.p < 0.05 && v.diagnosis.mcnemar.better > v.diagnosis.mcnemar.worse) || (v.fix.mcnemar.p < 0.05 && v.fix.mcnemar.better > v.fix.mcnemar.worse));
  const excludes25 = Object.values(vs).every((v) => v.diagnosis.diff_ci95[1]! < 0.25 && v.fix.diff_ci95[1]! < 0.25);
  const a1 = arms["arm1_raw"] as { diagnosis_rate: number | null; fix_rate: number | null };
  const a3 = arms["arm3_thread"] as { diagnosis_rate: number | null; fix_rate: number | null };
  // A ceiling (arm 1 at 90 % or more) or a floor (arm 3 at 10 % or less) leaves the rates nothing to show: it is
  // reported as such (plan "Size and power"), and the token / turn difference is the remaining signal.
  const ceiling = (a1.diagnosis_rate ?? 0) >= 0.9 && (a1.fix_rate ?? 0) >= 0.9;
  const floor = (a3.diagnosis_rate ?? 1) <= 0.1 && (a3.fix_rate ?? 1) <= 0.1;
  return {
    arms, vs_arm1: vs, ceiling, floor, unscored: all.length - results.length,
    verdict: beats ? "supported" : ceiling ? "ceiling: arm 1 at 90 % or more, rates cannot differ; see tokens and turns" : floor ? "floor: arm 3 at 10 % or less; see tokens and turns" : excludes25 ? "refuted at this size" : "inconclusive",
  };
}

export { listBugs };
