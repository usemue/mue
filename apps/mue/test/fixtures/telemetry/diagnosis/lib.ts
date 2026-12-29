// B22's agent-diagnosis corpus: the "shopkit" app, its 16 patches, and the helpers the harness and the corpus self-test
// share. A workspace is a fresh copy of the app (no .git, no ground truth), with the patch applied and the visible tests
// renamed from *.check.ts to *.test.ts (Mue's own `bun test` must not pick them up here).
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Page } from "playwright-core";

export const DIAGNOSIS_DIR = import.meta.dir;
export const APP_DIR = join(DIAGNOSIS_DIR, "shopkit");
export const BUGS_DIR = join(DIAGNOSIS_DIR, "bugs");

/** Where the hidden test lands in a workspace (the harness installs it after the agent's run). */
export const HIDDEN_TEST = "test/hidden.test.ts";
const CHECK_SUFFIX = ".check.ts";

export type Stratum = "at_throw" | "upstream" | "control";

export interface Truth {
  /** Relative to the app root. */
  readonly file: string;
  readonly function: string;
  /** The defect line in the patched source. */
  readonly line: number;
  readonly cause: string;
  readonly stratum: Stratum;
  readonly depends: "flag" | "order" | null;
}

export type TriggerStep = { readonly label: string } & (
  | { readonly click: string }
  | { readonly goto: string }
  | { readonly fill: readonly [string, string] }
  | { readonly wait: number }
);

export interface Bug {
  readonly id: string;
  readonly dir: string;
  readonly truth: Truth;
  readonly trigger: readonly TriggerStep[];
  /** The value of `globalThis.__SHOPKIT_FLAGS__` the trigger needs ({} when none). */
  readonly flags: Readonly<Record<string, boolean>>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function listBugs(): Bug[] {
  return readdirSync(BUGS_DIR)
    .filter((id) => statSync(join(BUGS_DIR, id)).isDirectory())
    .sort()
    .map((id) => {
      const dir = join(BUGS_DIR, id);
      const flagsPath = join(dir, "flags.json");
      return {
        id,
        dir,
        truth: readJson<Truth>(join(dir, "truth.json")),
        trigger: readJson<TriggerStep[]>(join(dir, "trigger.json")),
        flags: existsSync(flagsPath) ? readJson<Record<string, boolean>>(flagsPath) : {},
      };
    });
}

function run(cmd: string[], cwd: string): { ok: boolean; output: string } {
  const r = Bun.spawnSync(cmd, { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, output: `${r.stdout.toString()}${r.stderr.toString()}` };
}

/** Applies (or reverts) a bug's patch in a workspace with GNU patch, as `patch -p1` from the app root. */
export function applyPatch(bug: Bug, dir: string, options: { reverse?: boolean } = {}): void {
  const args = ["patch", "-p1", "--forward", "--no-backup-if-mismatch", "-s", "-i", join(bug.dir, "change.patch")];
  const r = run(options.reverse ? [...args, "-R"] : args, dir);
  if (!r.ok) throw new Error(`patch ${options.reverse ? "-R " : ""}for ${bug.id} failed: ${r.output}`);
}

/** Copies the bug's hidden test into the workspace, pointing its imports at the workspace's own sources. */
export function installHiddenTest(bug: Bug, dir: string): void {
  const source = readFileSync(join(bug.dir, `hidden${CHECK_SUFFIX}`), "utf8").replaceAll('"../../shopkit/src/', '"../src/');
  writeFileSync(join(dir, HIDDEN_TEST), source);
}

/** A fresh workspace in `dir`: the clean app, the bug's patch (none for `null`), and the hidden test if asked. */
export function prepareWorkspace(bug: Bug | null, dir: string, options: { hidden: boolean }): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(APP_DIR, dir, { recursive: true, filter: (src) => !/(^|\/)(node_modules|dist|\.git)(\/|$)/.test(relative(APP_DIR, src)) });
  const tests = join(dir, "test");
  for (const name of readdirSync(tests)) {
    if (name.endsWith(CHECK_SUFFIX)) renameSync(join(tests, name), join(tests, name.slice(0, -CHECK_SUFFIX.length) + ".test.ts"));
  }
  if (bug) applyPatch(bug, dir);
  if (bug && options.hidden) installHiddenTest(bug, dir);
}

export interface Bundle {
  readonly jsPath: string;
  readonly mapPath: string;
  /** The content-hashed file name, e.g. "main-3f9a2c1b.js". */
  readonly name: string;
}

/** Runs the workspace's own `bun build.ts` (minified, external source map, hashed name). */
export function buildBundle(dir: string): Bundle {
  const r = run(["bun", "build.ts"], dir);
  if (!r.ok) throw new Error(`build failed in ${dir}: ${r.output}`);
  const name = readdirSync(join(dir, "dist")).find((f) => /^main-[a-z0-9]+\.js$/.test(f));
  if (!name) throw new Error(`no main-<hash>.js in ${dir}/dist`);
  const jsPath = join(dir, "dist", name);
  return { jsPath, mapPath: `${jsPath}.map`, name };
}

/** Runs `bun test` in a workspace (TMPDIR and the rest of the environment inherited). */
export async function runTests(dir: string, which: "visible" | "hidden" | "all"): Promise<{ ok: boolean; output: string }> {
  const all = readdirSync(join(dir, "test"))
    .filter((f) => f.endsWith(".test.ts"))
    .map((f) => `./test/${f}`);
  const hidden = `./${HIDDEN_TEST}`;
  const files = which === "all" ? all : which === "hidden" ? all.filter((f) => f === hidden) : all.filter((f) => f !== hidden);
  if (files.length === 0) return { ok: false, output: `no ${which} tests in ${dir}` };
  const proc = Bun.spawn(["bun", "test", ...files], { cwd: dir, env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { ok: code === 0, output: `${stdout}${stderr}` };
}

/** The page that hosts a bundle: flags first, then `head` (e.g. the SDK's global handlers), then the app. */
export function indexHtml(bundleName: string, flags: Readonly<Record<string, boolean>>, head = ""): string {
  const flagJson = JSON.stringify(flags).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><title>shopkit</title><script>globalThis.__SHOPKIT_FLAGS__=${flagJson}</script>${head}</head><body><div id="app"></div><script src="/${bundleName}"></script></body></html>`;
}

/** Replays a trigger in a page that has the app loaded; `onAction` runs before each step (e.g. to add a breadcrumb). */
export async function runTrigger(
  page: Page,
  trigger: readonly TriggerStep[],
  onAction?: (step: TriggerStep, index: number) => void | Promise<void>,
  settleMs = 150,
): Promise<void> {
  for (const [index, step] of trigger.entries()) {
    await onAction?.(step, index);
    if ("click" in step) await page.click(step.click, { timeout: 5_000 });
    else if ("goto" in step) await page.evaluate((hash) => void (window.location.hash = hash), step.goto);
    else if ("fill" in step) await page.fill(step.fill[0], step.fill[1], { timeout: 5_000 });
    else await page.waitForTimeout(step.wait);
    await page.waitForTimeout(settleMs);
  }
}

const HINT_WORDS = /\b(bugs?|buggy|fix|fixes|fixed|fixing|fixme|todo|seed|seeds|seeded|seeding|broken|wrong|defects?|defective|intentional|intentionally)\b/i;
const TEST_NAMES = /([._](test|spec)\.[a-z]+)$/i;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist" || name === ".git") return [];
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** What an agent could read as a hint (app, patches, triggers), and files Mue's test runner would pick up. Empty = clean. */
export function hygiene(): string[] {
  const problems: string[] = [];
  const scan = (path: string, name: string | null) => {
    const rel = relative(DIAGNOSIS_DIR, path);
    if (name !== null && HINT_WORDS.test(name)) problems.push(`${rel}: file name`);
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        const m = HINT_WORDS.exec(line);
        if (m) problems.push(`${rel}:${i + 1}: "${m[0]}"`);
      });
  };
  for (const path of walk(APP_DIR)) scan(path, relative(APP_DIR, path));
  for (const bug of listBugs()) {
    scan(join(bug.dir, "change.patch"), null);
    scan(join(bug.dir, "trigger.json"), null);
  }
  for (const path of walk(DIAGNOSIS_DIR)) {
    if (TEST_NAMES.test(path)) problems.push(`${relative(DIAGNOSIS_DIR, path)}: matches a test-file pattern`);
    if (path.endsWith(".orig") || path.endsWith(".rej")) problems.push(`${relative(DIAGNOSIS_DIR, path)}: patch leftover`);
  }
  return problems;
}
