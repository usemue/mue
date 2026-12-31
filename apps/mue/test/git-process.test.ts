// The long-lived `git cat-file` behind `Repo.head`, `resolve` and `read` (src/server/git.ts): whatever happens to it,
// or to the repository under it, an answer is the one a git process started for that question alone would give.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Repo } from "../src/server/git.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const HOUR = 3_600_000;
const ada = { handle: "ada", id: null };
let env: TestEnv;
let root: string;
let n = 0;
let repo: Repo;

const git = (...args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", repo.dir, ...args]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};
/** The process now answering. */
const running = (r = repo) => r["objects"]!.git["p"];
const until = async (what: () => boolean) => { while (!what()) await Bun.sleep(5); };
const make = async (tickMs = HOUR) => {
  const r = new Repo(`git${++n}`, `${root}/r${n}`, env.sql, "content", tickMs);
  await r.ensure();
  return r;
};

beforeAll(async () => {
  env = await testEnv();
  root = mkdtempSync(`${tmpdir()}/mue-git-`);
});
afterAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await env.close();
});
beforeEach(async () => { repo = await make(); });

describe("one git process answers a repository's reads", () => {
  test("across commits and a repack, each commit seen as it lands", async () => {
    const first = await repo.write({ "a.md": "one" }, ada, "one");
    const { pid } = running();
    for (let i = 0; i < 5; i++) {
      const { sha } = await repo.write({ "a.md": `v${i}` }, ada, "more");
      expect(await repo.head()).toBe(sha);
      expect(await repo.read("a.md")).toBe(`v${i}`);
    }
    git("gc", "-q", "--prune=now");
    expect(await repo.read("a.md")).toBe("v4");
    const last = await repo.write({ "a.md": "last" }, ada, "last");
    expect(await repo.read("a.md")).toBe("last");
    // A short SHA, cut after its first letter: one of digits alone is read as a revision's number.
    expect(await repo.read("a.md", first.sha.slice(0, Math.max(9, first.sha.search(/[a-f]/) + 1)))).toBe("one");
    expect(await repo.resolve(last.sha)).toBe(last.sha);
    await expect(repo.resolve("0000000")).rejects.toMatchObject({ status: 404 });
    expect(running().pid).toBe(pid);
  });

  test("many questions at once, each with its own answer: big, empty, absent, a folder, odd names", async () => {
    const files: Record<string, string> = { "big.md": "é".repeat(3_000_000), "empty.md": "", "dir/a.md": "in a folder", "Équipe & co.md": "accents", " spaced ": "spaces", "x missing": "not missing" };
    for (let i = 0; i < 100; i++) files[`n/${i}.md`] = `${i}\n`.repeat(i);
    await repo.write(files, ada, "many");
    const asked = [...Object.keys(files), "absent.md", "dir", "x"].flatMap((p) => [p, p]);
    const got = await Promise.all(asked.map((p) => repo.read(p)));
    for (const [i, p] of asked.entries()) expect(got[i] === (files[p] ?? null), p).toBe(true);
  });

  test("a name is never cut short: with a control character it is another file, or none", async () => {
    await repo.write({ "secret.md": "secret", "two\nlines.md": "two lines" }, ada, "names");
    for (const c of ["\0", "\n", "\r", "\0.md", "\n.md"]) expect(await repo.read(`secret.md${c}`), JSON.stringify(c)).toBe(null);
    expect(await repo.read("two\nlines.md")).toBe("two lines");
  });
});

describe("the process or its repository fails", () => {
  test("killed with questions out: all are answered, and the next question starts another", async () => {
    const { sha, rev } = await repo.write({ "a.md": "a", "b.md": "b" }, ada, "files");
    const p = running();
    p.kill("SIGSTOP");
    // By revision number, so the file itself is the question out.
    const asked = Promise.all([repo.read("a.md", `r${rev}`), repo.head(), repo.read("b.md", `r${rev}`), repo.read("absent.md", `r${rev}`)]);
    await until(() => repo["objects"]!.git["waiting"].length === 4);
    p.kill("SIGKILL");
    expect(await asked).toEqual(["a", sha, "b", null]);
    expect(await repo.read("a.md")).toBe("a");
    expect(running().pid).not.toBe(p.pid);
  });

  test("hung: it is killed, and its questions are answered", async () => {
    repo = await make(20);
    const { sha, rev } = await repo.write({ "a.md": "a" }, ada, "file");
    await repo.head();
    const p = running();
    p.kill("SIGSTOP");
    expect(await Promise.all([repo.read("a.md", `r${rev}`), repo.head()])).toEqual(["a", sha]);
    await p.exited;
    expect(p.signalCode).toBe("SIGKILL");
  });

  test("a damaged object loses its own path alone", async () => {
    await repo.write({ "a.md": "a", "bad.md": "bad", "b.md": "b" }, ada, "files");
    const oid = git("rev-parse", "HEAD:bad.md");
    const file = `${repo.dir}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
    chmodSync(file, 0o644);
    writeFileSync(file, "not an object");
    for (let i = 0; i < 2; i++) expect(await Promise.all(["a.md", "bad.md", "b.md"].map((p) => repo.read(p)))).toEqual(["a", null, "b"]);
  });

  test("a repository deleted and made again, or moved away and replaced, is read from its new self", async () => {
    await repo.write({ "a.md": "old" }, ada, "old");
    const old = running();
    rmSync(repo.dir, { recursive: true });
    await expect(repo.head()).rejects.toThrow();
    await expect(repo.read("a.md")).rejects.toThrow();
    expect(await old.exited).toBe(0);

    for (const [text, away] of [["new", () => rmSync(repo.dir, { recursive: true })], ["newer", () => renameSync(repo.dir, `${repo.dir}-away`)], ["newest", () => {}]] as const) {
      await repo.ensure();
      expect(await repo.read("a.md")).toBe(null);
      const { sha } = await repo.write({ "a.md": text }, ada, text);
      expect(await repo.head()).toBe(sha);
      expect(await repo.read("a.md")).toBe(text);
      away();
    }
  });
});

describe("nothing is left behind", () => {
  test("an idle process ends, and restarts leave no pipe open", async () => {
    // git is killed if it does not answer within two ticks: a busy host needs the time.
    const repos = await Promise.all(Array.from({ length: 4 }, () => make(200)));
    for (const r of repos) await r.write({ "a.md": "a" }, ada, "file");
    const round = () => Promise.all(repos.map(async (r) => {
      expect(await r.read("a.md")).toBe("a");
      expect(await running(r).exited).toBe(0);
    }));
    await round();
    const open = () => readdirSync("/dev/fd").length;
    const before = open();
    for (let i = 0; i < 4; i++) await round();
    // Fewer than one for each of the 16 restarts: a pipe may close a moment after its process.
    await until(() => open() <= before + 2);
  });

  test("a script gets its answer, then ends without waiting for the process", async () => {
    await repo.write({ "a.md": "a" }, ada, "file");
    const p = Bun.spawn([process.execPath, "-e", `
      import { Repo } from ${JSON.stringify(`${import.meta.dir}/../src/server/git.ts`)};
      const repo = new Repo("script", ${JSON.stringify(repo.dir)}, null, "content", ${HOUR});
      const text = repo.read("a.md");
      repo.objects.git.p.kill("SIGSTOP");
      Bun.spawn(["sh", "-c", "sleep 0.2; kill -CONT " + repo.objects.git.p.pid]).unref();
      text.then((t) => console.log(t));
    `], { stdout: "pipe", stderr: "pipe" });
    expect([await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited]).toEqual(["a\n", "", 0]);
  });
});
