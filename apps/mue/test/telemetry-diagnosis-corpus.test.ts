// B22's agent-diagnosis corpus self-test: hygiene, strata, and that every patch makes its hidden test fail (and only it).
// The Chromium replay of every trigger runs only with TELEMETRY_DIAGNOSIS_BROWSER=1.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_DIR,
  applyPatch,
  buildBundle,
  HIDDEN_TEST,
  hygiene,
  indexHtml,
  listBugs,
  prepareWorkspace,
  runTests,
  runTrigger,
  type Bug,
  type Bundle,
} from "./fixtures/telemetry/diagnosis/lib.ts";
import { analyse, scoreDiagnosis, unscored, type RunResult } from "../scripts/telemetry-diagnosis.ts";

const ROOT = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "b22-corpus-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const bugs = listBugs();

function count<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + 1;
  return out;
}

describe("B22 diagnosis corpus", () => {
  test("hygiene: no hints in the app, patches or triggers; no files Mue's runner would pick up", () => {
    expect(hygiene()).toEqual([]);
  });

  test("16 bugs: 6 at the throw, 6 upstream, 4 controls; 2 flag- and 2 order-dependent non-controls", () => {
    expect(bugs).toHaveLength(16);
    expect(count(bugs, (b) => b.truth.stratum)).toEqual({ at_throw: 6, upstream: 6, control: 4 });
    const nonControls = bugs.filter((b) => b.truth.stratum !== "control");
    expect(count(nonControls, (b) => String(b.truth.depends))).toEqual({ null: 8, flag: 2, order: 2 });
    for (const bug of bugs) {
      if (bug.truth.stratum === "control") expect(bug.truth.depends).toBeNull();
      expect(bug.truth.depends === "flag").toBe(Object.keys(bug.flags).length > 0);
      expect(bug.trigger.length).toBeGreaterThan(0);
      expect(bug.truth.cause.length).toBeGreaterThan(20);
    }
  });

  test("a hidden test never asks for text the patch removed from the app (it must pass with any correct fix)", () => {
    const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [readFileSync(join(dir, e.name), "utf8")] : []));
    const app = sources(join(APP_DIR, "src")).join("\n");
    const unknowable: string[] = [];
    for (const bug of listBugs()) {
      const patch = readFileSync(join(bug.dir, "change.patch"), "utf8").split("\n");
      const removed = patch.filter((l) => l.startsWith("-") && !l.startsWith("---")).join("\n");
      const added = patch.filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");
      const hidden = readFileSync(join(bug.dir, "hidden.check.ts"), "utf8");
      for (const m of hidden.matchAll(/"([^"\\]{3,})"|'([^'\\]{3,})'/g)) {
        const lit = m[1] ?? m[2]!;
        const count = (s: string) => s.split(lit).length - 1;
        if (count(removed) && count(app) - count(removed) + count(added) === 0) unknowable.push(`${bug.id}: ${lit}`);
      }
    }
    expect(unknowable).toEqual([]);
  });

  test("a workspace without the hidden test carries no ground truth and no .git", () => {
    const bug = bugs[0]!;
    const dir = join(ROOT, "plain");
    prepareWorkspace(bug, dir, { hidden: false });
    const names = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? names(join(d, e.name)).map((n) => `${e.name}/${n}`) : [e.name]));
    const files = names(dir);
    expect(files).not.toContain(HIDDEN_TEST);
    expect(files.filter((f) => /truth|trigger|flags\.json|\.git|\.check\.ts|\.orig$|\.rej$/.test(f))).toEqual([]);
    expect(files).toContain("test/cart.test.ts");
    expect(files).toContain("build.ts");
  });

  test(
    "the visible tests pass on the clean app; each patch fails its hidden test only, and reverting it passes all",
    async () => {
      const clean = join(ROOT, "clean");
      prepareWorkspace(null, clean, { hidden: false });
      const cleanRun = await runTests(clean, "visible");
      expect(cleanRun.ok, cleanRun.output).toBe(true);

      const problems = await Promise.all(
        bugs.map(async (bug): Promise<string[]> => {
          const dir = join(ROOT, bug.id);
          prepareWorkspace(bug, dir, { hidden: true });
          const out: string[] = [];
          const defect = readFileSync(join(dir, bug.truth.file), "utf8").split("\n")[bug.truth.line - 1] ?? "";
          if (!readFileSync(join(bug.dir, "change.patch"), "utf8").includes(`\n+${defect}\n`)) out.push(`${bug.id}: truth line ${bug.truth.line} is not an added line`);
          if (!readFileSync(join(dir, bug.truth.file), "utf8").includes(`function ${bug.truth.function}(`)) out.push(`${bug.id}: no function ${bug.truth.function}`);
          const [visible, hidden] = await Promise.all([runTests(dir, "visible"), runTests(dir, "hidden")]);
          if (!visible.ok) out.push(`${bug.id}: visible tests fail with the patch\n${visible.output}`);
          if (hidden.ok) out.push(`${bug.id}: hidden test passes with the patch`);
          applyPatch(bug, dir, { reverse: true });
          const reverted = await runTests(dir, "all");
          if (!reverted.ok) out.push(`${bug.id}: tests fail after reverting the patch\n${reverted.output}`);
          return out;
        }),
      );
      expect(problems.flat()).toEqual([]);
    },
    120_000,
  );
});

// ---- Chromium: every trigger throws in the minified bundle (and never on the clean app) ---------------------------------

const CHROMIUM = process.env["MUE_CHROMIUM"] ?? "/usr/bin/chromium";

/** Stands in for the SDK's global handlers: records uncaught errors and unhandled rejections. */
const CAPTURE = `<script>window.__errors=[];
addEventListener("error",function(e){__errors.push({kind:"error",message:String(e.error&&e.error.message||e.message),stack:String(e.error&&e.error.stack||"")})});
addEventListener("unhandledrejection",function(e){var r=e.reason;__errors.push({kind:"rejection",message:String(r&&r.message||r),stack:String(r&&r.stack||"")})});</script>`;

interface Caught {
  kind: "error" | "rejection";
  message: string;
  stack: string;
}

async function replay(browser: import("playwright-core").Browser, bundle: Bundle, bug: Bug): Promise<{ atLoad: Caught[]; caught: Caught[] }> {
  const js = readFileSync(bundle.jsPath);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r) =>
      new URL(r.url).pathname === `/${bundle.name}`
        ? new Response(js, { headers: { "content-type": "text/javascript" } })
        : new Response(indexHtml(bundle.name, bug.flags, CAPTURE), { headers: { "content-type": "text/html" } }),
  });
  const page = await browser.newPage();
  try {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.waitForSelector("#app .shell");
    await page.waitForTimeout(100);
    const read = () => page.evaluate(() => (window as unknown as { __errors: Caught[] }).__errors);
    const atLoad = await read();
    await runTrigger(page, bug.trigger);
    await page.waitForFunction(() => (window as unknown as { __errors: unknown[] }).__errors.length > 0, null, { timeout: 2_000 }).catch(() => undefined);
    return { atLoad, caught: (await read()).slice(atLoad.length) };
  } finally {
    await page.close();
    void server.stop(true);
  }
}

function innermostFrame(stack: string): string {
  return stack.split("\n").find((line) => /^\s+at /.test(line))?.trim() ?? "";
}

test.skipIf(!process.env["TELEMETRY_DIAGNOSIS_BROWSER"])(
  "Chromium: each trigger throws uncaught inside the minified bundle; controls have unique messages; the clean app stays quiet",
  async () => {
    expect(existsSync(CHROMIUM)).toBe(true);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox"] });
    try {
      const cleanDir = join(ROOT, "browser-clean");
      prepareWorkspace(null, cleanDir, { hidden: false });
      const cleanBundle = buildBundle(cleanDir);
      const messages = new Map<string, string>();
      const problems: string[] = [];
      for (const bug of bugs) {
        const dir = join(ROOT, `browser-${bug.id}`);
        prepareWorkspace(bug, dir, { hidden: false });
        const bundle = buildBundle(dir);
        expect(bundle.name).toMatch(/^main-[a-z0-9]+\.js$/);
        expect(existsSync(bundle.mapPath)).toBe(true);
        const { atLoad, caught } = await replay(browser, bundle, bug);
        const first = caught[0];
        if (atLoad.length > 0) problems.push(`${bug.id}: threw at load: ${atLoad[0]?.message}`);
        if (!first) {
          problems.push(`${bug.id}: the trigger did not throw`);
          continue;
        }
        const frame = innermostFrame(first.stack);
        if (!frame.includes(`/${bundle.name}:`)) problems.push(`${bug.id}: innermost frame not in the bundle: ${frame || first.stack}`);
        messages.set(bug.id, first.message);
        console.log(`${bug.id} ${bug.truth.stratum.padEnd(8)} ${first.kind.padEnd(9)} ${first.message}  [${frame}]`);
        const quiet = await replay(browser, cleanBundle, bug);
        if (quiet.atLoad.length + quiet.caught.length > 0) problems.push(`${bug.id}: the clean app threw: ${[...quiet.atLoad, ...quiet.caught][0]?.message}`);
      }
      for (const bug of bugs.filter((b) => b.truth.stratum === "control")) {
        const message = messages.get(bug.id);
        const others = [...messages].filter(([id, m]) => id !== bug.id && m === message);
        if (message && others.length > 0) problems.push(`${bug.id}: control message also thrown by ${others.map(([id]) => id).join(", ")}`);
      }
      expect(problems).toEqual([]);
    } finally {
      await browser.close();
    }
  },
  300_000,
);

// P4 step 0: the B22 harness fixes the P3 mock asked for (the zombie deadline is in `oneRun`, outside a unit test's reach).
describe("B22 harness: scoring and limit answers", () => {
  const truth = { file: "src/cart.ts", function: "setQty", stratum: "s", cause: "c" } as unknown as Bug["truth"];
  test("the function match drops a trailing parenthetical, as the file match drops `:line`", () => {
    expect(scoreDiagnosis(truth, { file: "src/cart.ts:43", function: "setQty (line-quantity update, cart.ts:43)" })).toEqual({ diagnosis: true, file_only: false });
    expect(scoreDiagnosis(truth, { file: "cart.ts", function: "Cart.setQty()" }).diagnosis).toBe(true);
    expect(scoreDiagnosis(truth, { file: "src/cart.ts", function: "setQtyAll (x)" })).toEqual({ diagnosis: false, file_only: true });
  });
  test("an error after at most one turn is unscored: left out of the rates and counted apart", () => {
    const run = (o: Partial<RunResult>): RunResult => ({ bug: "b01", arm: "arm1_raw", run: 0, order: 0, diagnosis: false, file_only: false, fix: false, answer: null, turns: 1, input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_creation_tokens: null, cost_usd: null, wall_s: 0.5, error: null, ...o });
    expect(unscored(run({ error: "error_during_execution", turns: 1 }))).toBe(true);
    expect(unscored(run({ error: "error_max_turns", turns: 30 }))).toBe(false);
    expect(unscored(run({ error: null }))).toBe(false);
    const bug = { id: "b01", truth } as unknown as Bug;
    const a = analyse([run({ diagnosis: true, fix: true, turns: 4 }), run({ run: 1, error: "limit", turns: 0 })], [bug]) as { unscored: number; arms: Record<string, { runs: number; diagnosis_rate: number }> };
    expect(a.unscored).toBe(1);
    expect(a.arms["arm1_raw"]).toMatchObject({ runs: 1, diagnosis_rate: 1 });
  });
});
