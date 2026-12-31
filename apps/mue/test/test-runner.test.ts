// scripts/test.ts, the runner of `bun run check`: what it must never let pass.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { allowed, failures, overLimit, rerun, runFile, testFiles, unused, type Case, type Ran } from "../scripts/test.ts";

const dir = mkdtempSync(`${tmpdir()}/mue-runner-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ran = async (name: string, body: string) => {
  writeFileSync(`${dir}/${name}.test.ts`, `import { describe, expect, test } from "bun:test";\n${body}\n`);
  const r = await runFile(`${dir}/${name}.test.ts`, `${dir}/${name}`);
  return { ok: r.ok, results: r.cases.map((c) => [c.name, c.result]), said: r.ok ? [] : failures(r).map((l) => l.replace(`${dir}/`, "")) };
};

test("a file passes only when bun test does and reports its tests", async () => {
  const [good, bad, gone, late] = await Promise.all([
    ran("good", `describe("a <b> & 'c'", () => { test('says "d"', () => {}); test.skip("later", () => {}); describe("in", () => test("deep", () => {})); });`),
    ran("bad", `test("one", () => {}); test("two", () => expect(1).toBe(2));`),
    ran("gone", `test("one", () => process.exit(0));`),
    ran("late", `test("one", () => {}); throw new Error("outside a test");`),
  ]);
  expect(good).toEqual({ ok: true, results: [[`a <b> & 'c' > says "d"`, "pass"], ["a <b> & 'c' > later", "skip"], ["a <b> & 'c' > in > deep", "pass"]], said: [] });
  expect(bad).toEqual({ ok: false, results: [["one", "pass"], ["two", "fail"]], said: [`bad.test.ts: "two" failed`] });
  expect(gone).toEqual({ ok: false, results: [], said: ["gone.test.ts: bun test ended with 0 and no test reported"] });
  expect(late.ok).toBe(false);
});

test("a test over 2 s needs its line in test/slow-tests.txt, and a line needs its test", () => {
  const list = allowed("# why\n\na|group > slow  # a real wait\nb|gone  # was slow\n");
  const at = (file: string, name: string, seconds: number): Case => ({ file: `test/${file}.test.ts`, name, title: name, seconds, result: "pass" });
  const all = [at("a", "group > slow one", 9), at("a", "slow", 2.1), at("a", "quick", 1.9), at("b", "group > slow", 3)];
  expect(overLimit(all, list)).toEqual([all[1]!, all[3]!]);
  expect(unused(all, list)).toEqual([{ file: "test/b.test.ts", text: "gone" }]);
  expect(() => allowed("a|no reason")).toThrow("no reason");
});

test("a test over the limit runs again without the rest of its file, by its exact name", async () => {
  writeFileSync(`${dir}/again.test.ts`, `import { describe, expect, test } from "bun:test";
let made = false;
describe("a (b)", () => describe("c > d", () => { test("takes [1] $x | y.", () => { made = true; }); test("takes [1] $x | y. too", () => {}); }));
test("needs the first", () => expect(made).toBe(true));
`);
  const ranOf: string[][] = [];
  const run = async (tests?: Case[]) => {
    const r = await runFile(`${dir}/again.test.ts`, `${dir}/again${ranOf.length}`, {}, undefined, tests);
    ranOf.push(r.cases.filter((c) => c.result !== "skip").map((c) => c.title));
    return r;
  };
  const [first, , needy] = (await run()).cases;
  expect(await rerun([first!], run)).toMatchObject({ ran: { ok: true }, still: [] });
  // One that cannot pass on its own gets its whole file.
  expect(await rerun([needy!], run)).toMatchObject({ ran: { ok: true }, still: [] });
  const whole = ["takes [1] $x | y.", "takes [1] $x | y. too", "needs the first"];
  expect(ranOf).toEqual([whole, ["takes [1] $x | y."], ["needs the first"], whole]);
});

test("a second run lets no slow, failing or missing test pass", async () => {
  const one = (seconds: number, result: Case["result"] = "pass"): Case => ({ file: "f", name: "g > one", title: "one", seconds, result });
  const as = (...cases: Case[]): Ran => ({ file: "f", ok: cases.every((c) => c.result !== "fail"), code: 0, seconds: 1, cases, log: "" });
  const again = async (alone: Ran, whole: Ran) => {
    const { ran, still } = await rerun([one(3)], async (tests) => tests ? alone : whole);
    return { from: ran === alone ? "alone" : "whole", ok: ran.ok, still: still.map((c) => c.seconds) };
  };
  expect(await again(as(one(1)), as(one(9)))).toEqual({ from: "alone", ok: true, still: [] });
  for (const alone of [as(one(2.5)), as(one(1, "fail")), as(one(0, "skip")), as()]) {
    expect(await again(alone, as(one(1.5)))).toEqual({ from: "whole", ok: true, still: [] });
    expect(await again(alone, as(one(2.1)))).toEqual({ from: "whole", ok: true, still: [2.1] });
    expect(await again(alone, as(one(1, "fail")))).toEqual({ from: "whole", ok: false, still: [] });
  }
});

test("test files are found in subfolders and as .tsx", () => {
  for (const d of ["src/web", "test/support", "node_modules/x"]) mkdirSync(`${dir}/app/${d}`, { recursive: true });
  for (const f of ["src/web/view.test.tsx", "src/web/view.tsx", "test/a.test.ts", "test/support/deep.test.ts", "node_modules/x/b.test.ts"]) writeFileSync(`${dir}/app/${f}`, "");
  expect(testFiles(`${dir}/app/`)).toEqual(["src/web/view.test.tsx", "test/a.test.ts", "test/support/deep.test.ts"]);
});

test("stopped while its cluster starts, the runner leaves no cluster or folder", async () => {
  const tmp = mkdtempSync(`${tmpdir()}/r-`); // short: a socket's path has a limit
  try {
    const p = Bun.spawn([process.execPath, `${import.meta.dir}/../scripts/test.ts`, "--slow"], { env: { ...process.env, TMPDIR: tmp }, stdout: "ignore", stderr: "ignore" });
    while (!readdirSync(tmp).some((f) => f.startsWith("mue-test-"))) await Bun.sleep(5);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(130);
    expect(readdirSync(tmp)).toEqual([]);
    expect(Bun.spawnSync(["pgrep", "-f", tmp]).stdout.toString()).toBe("");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
