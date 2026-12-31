// Runs the tests of `bun run check` (every file but the slow lane's), or with `--slow` those of `bun run check:slow`.
//
// Each file is its own `bun test`, six at a time, the largest first: the size of a file tells its time well enough, and
// no list of timings has to be kept. Each of the six has its own Postgres cluster, which its files take turns on. They
// cannot share one: an event is read only once every older transaction of the whole cluster has ended
// (`pg_snapshot_xmin`, server/events.ts), so an open transaction in one file's database hides events in another's.
//
// A test over LIMIT_S fails the run, unless test/slow-tests.txt has it. Six files at once slow each other down, so one
// that is over runs again with nothing beside it, and only that time counts. Without the rest of its file, that is, unless
// it then does not pass, or is over again: it may need what the tests before it did, so the whole file has the last word.
// So a test that is slow only because of what its file did before it passes when it
// is quick alone. Only the time is missed: every test still has to pass.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { newTestCluster } from "../src/testkit.ts";

const APP = new URL("..", import.meta.url).pathname;
const LIMIT_S = 2;
const AT_ONCE = Math.min(6, availableParallelism()); // eight were too many for an 8-thread machine
/** Real wrappers, Vite servers, memory soaks and initdb: `bun run check:slow`, one file at a time, with no limit. */
const SLOW_LANE = ["pgcluster", "preview-memory", "preview-sh", "previews-live"].map((f) => `test/${f}.test.ts`);

/** `name`: with its groups; `title`: its own. */
export interface Case { file: string; name: string; title: string; seconds: number; result: "pass" | "fail" | "skip" }
export interface Allowed { file: string; text: string }

const unescape = (s: string) => s.replace(/&(lt|gt|quot|apos|amp|#(\d+));/g, (_, e: string, n?: string) => n ? String.fromCodePoint(Number(n)) : { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[e]!);

/** The test files under `app`, as `bun test` finds them there. */
export const testFiles = (app: string): string[] => [...new Bun.Glob("{src,scripts,test}/**/*.test.{ts,tsx}").scanSync(app)].sort();

/** The tests in a JUnit report of `bun test`. */
export function cases(file: string, xml: string): Case[] {
  const suites: string[] = []; // the file, then the groups the next test is in; `classname` has those the other way round
  return [...xml.matchAll(/<testsuite ([^>]*)>|<testcase ([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)|<\/testsuite>/g)].flatMap(([, suite, test, inside = ""]) => {
    const at = (key: string) => unescape(new RegExp(`(?:^| )${key}="([^"]*)"`).exec(suite ?? test!)?.[1] ?? "");
    if (suite) return suites.push(at("name")), [];
    if (!test) return suites.pop(), [];
    return {
      file, name: [...suites.slice(1), at("name")].join(" > "), title: at("name"), seconds: Number(at("time")),
      result: /<(failure|error)\b/.test(inside) ? "fail" as const : inside.includes("<skipped") ? "skip" as const : "pass" as const,
    };
  });
}

/** The entries of test/slow-tests.txt: `<file>|<text in the test's name>  # <why>`. */
export const allowed = (text: string): Allowed[] => text.split("\n").filter((l) => l && !l.startsWith("#")).map((l) => {
  const m = /^([^|]+)\|(.+?)  # \S/.exec(l);
  if (!m) throw new Error(`test/slow-tests.txt: not <file>|<text>  # <why>: ${l}`);
  return { file: `test/${m[1]}.test.ts`, text: m[2]! };
});

const covers = (a: Allowed, c: Case) => a.file === c.file && c.name.includes(a.text);
export const overLimit = (all: Case[], list: Allowed[]) => all.filter((c) => c.seconds > LIMIT_S && !list.some((a) => covers(a, c)));
export const unused = (all: Case[], list: Allowed[]) => list.filter((a) => !all.some((c) => covers(a, c)));

export interface Ran { file: string; ok: boolean; code: number; seconds: number; cases: Case[]; log: string }

/** `bun test -t`: the tests with these titles. Those with the same title in another group run along, which does no harm. */
const only = (tests: Case[]) => `(?:^| )(?:${tests.map((c) => c.title.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|")})$`;

/** One file, or only `tests` of it, in its own `bun test`, its report and output in `<base>.xml` and `.log`. A run that reports no test failed, whatever its exit code. */
export async function runFile(file: string, base: string, env: Record<string, string> = {}, running = new Set<Bun.Subprocess>(), tests?: Case[]): Promise<Ran> {
  const log = openSync(`${base}.log`, "w"); // a file, not a pipe: what a test leaves running would hold a pipe open
  const started = Date.now();
  const p = Bun.spawn([process.execPath, "test", "--timeout", "30000", "--reporter=junit", `--reporter-outfile=${base}.xml`, ...(tests ? ["-t", only(tests)] : []), file.startsWith("/") ? file : `./${file}`], {
    cwd: APP, env: { ...process.env, ...env }, stdin: "ignore", stdout: log, stderr: log,
  });
  running.add(p);
  const code = await p.exited;
  running.delete(p);
  closeSync(log);
  const found = cases(file, await Bun.file(`${base}.xml`).text().catch(() => ""));
  return { file, ok: code === 0 && found.length > 0, code, seconds: (Date.now() - started) / 1000, cases: found, log: readFileSync(`${base}.log`, "utf8") };
}

/** What went wrong in a file that did not pass, a line for each. */
export function failures(r: Ran): string[] {
  const failed = r.cases.filter((c) => c.result === "fail");
  return failed.length ? failed.map((c) => `${r.file}: "${c.name}" failed`) : [`${r.file}: bun test ended with ${r.code}${r.cases.length ? "" : " and no test reported"}`];
}

/** The tests of a file that were over the limit, run again: alone, else with their whole file. `still`: those over again. */
export async function rerun(over: Case[], run: (tests?: Case[]) => Promise<Ran>): Promise<{ ran: Ran; still: Case[] }> {
  const again = (r: Ran) => r.cases.filter((c) => over.some((o) => o.name === c.name));
  const slow = (r: Ran) => again(r).filter((c) => c.seconds > LIMIT_S);
  const alone = await run(over);
  const passed = new Set(again(alone).filter((c) => c.result === "pass").map((c) => c.name));
  if (alone.ok && over.every((c) => passed.has(c.name)) && !slow(alone).length) return { ran: alone, still: [] };
  const ran = await run();
  return { ran, still: slow(ran) };
}

async function main(slow: boolean): Promise<boolean> {
  const files = slow ? SLOW_LANE : testFiles(APP).filter((f) => !SLOW_LANE.includes(f));
  const list = allowed(readFileSync(`${APP}test/slow-tests.txt`, "utf8"));
  const started = Date.now();

  const running = new Set<Bun.Subprocess>();
  const clusters: Awaited<ReturnType<typeof newTestCluster>>[] = [];
  const dir = mkdtempSync(`${tmpdir()}/mue-check-`);
  const clean = () => {
    for (const c of clusters.splice(0)) c.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  let stopping = false;
  let starting: Promise<unknown> = Promise.resolve();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    for (const p of running) p.kill("SIGTERM");
    await starting; // a cluster can be stopped only once it has started
    await Promise.all([...running].map((p) => p.exited));
    clean();
    process.exit(130);
  });

  /** Goes no further once a signal came: its handler above ends the process. */
  const unlessStopping = () => stopping ? new Promise<never>(() => {}) : undefined;

  let n = 0;
  const run = async (file: string, { cluster }: (typeof clusters)[number], tests?: Case[]) => {
    const r = await runFile(file, `${dir}/${n++}`, { MUE_TEST_CLUSTER: `${cluster.port}:${cluster.dir}` }, running, tests);
    await unlessStopping();
    return r;
  };

  try {
    const lanes = slow ? 1 : AT_ONCE;
    const starts = Promise.allSettled(Array.from({ length: lanes }, async () => void clusters.push(await newTestCluster())));
    starting = starts;
    const made = await starts;
    await unlessStopping();
    for (const m of made) if (m.status === "rejected") throw m.reason;

    const size = (f: string) => statSync(`${APP}${f}`).size;
    const queue = files.map((file) => ({ file, size: size(file) })).sort((a, b) => b.size - a.size).map((f) => f.file);
    const done: Ran[] = [];
    await Promise.all(clusters.map(async (cluster) => {
      for (let file; (file = queue.shift()); ) {
        const r = await run(file, cluster);
        done.push(r);
        console.log(`${r.ok ? "ok    " : "FAILED"} ${r.file} (${r.cases.length} tests, ${r.seconds.toFixed(1)} s)`);
      }
    }));

    const all = done.flatMap((r) => r.cases);
    const problems: string[] = [];
    // A file that failed is reported for that, not run again for its time.
    const over = slow ? [] : overLimit(done.filter((r) => r.ok).flatMap((r) => r.cases), list);
    for (const file of new Set(over.map((c) => c.file))) {
      console.log(`again, alone: ${file}, for ${over.filter((c) => c.file === file).map((c) => `"${c.name}" (${c.seconds.toFixed(1)} s)`).join(", ")}`);
      const { ran, still } = await rerun(over.filter((c) => c.file === file), (tests) => run(file, clusters[0]!, tests));
      if (!ran.ok) done.push(ran);
      problems.push(...still.map((c) => `${c.file}: "${c.name}" takes ${c.seconds.toFixed(1)} s, over ${LIMIT_S} s: make it faster, or give the reason in test/slow-tests.txt`));
    }
    if (!slow) problems.push(...unused(all, list).map((a) => `test/slow-tests.txt: no test in ${a.file} has "${a.text}" in its name`));

    console.log(`\nSlowest files:\n${done.toSorted((a, b) => b.seconds - a.seconds).slice(0, 10).map((r) => `${r.seconds.toFixed(1).padStart(6)} s  ${r.file}`).join("\n")}`);
    for (const r of done.filter((x) => !x.ok)) {
      console.log(`\n---- ${r.file}\n${r.log.trimEnd()}`);
      problems.unshift(...failures(r));
    }
    const count = (result: Case["result"]) => all.filter((c) => c.result === result).length;
    console.log(`\n${problems.map((p) => `${p}\n`).join("")}${count("pass")} pass, ${count("skip")} skip, ${count("fail")} fail in ${files.length} files, ${lanes} at a time [${((Date.now() - started) / 1000).toFixed(1)} s]`);
    return !problems.length;
  } finally {
    if (!stopping) clean();
  }
}

if (import.meta.main) process.exit((await main(process.argv.includes("--slow"))) ? 0 : 1);
