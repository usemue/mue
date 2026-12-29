// A fake app checkout for fix ancestry (plan D2, "Mocks"): main has c1 → c2 (the fix) → c3; a branch off c1 has b1
// (no fix). Returns the folder and the commits by name.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

export function fakeCheckout(): { dir: string; sha: Record<"c1" | "c2" | "c3" | "b1", string> } {
  const dir = mkdtempSync(`${tmpdir()}/mue-app-`);
  const run = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  const commit = (msg: string) => {
    run("commit", "-q", "--allow-empty", "-m", msg);
    return run("rev-parse", "HEAD");
  };
  run("init", "-q", "-b", "main");
  const c1 = commit("c1");
  const c2 = commit("c2 fix");
  const c3 = commit("c3");
  run("checkout", "-q", "-b", "side", c1);
  const b1 = commit("b1");
  run("checkout", "-q", "main");
  return { dir, sha: { c1, c2, c3, b1 } };
}
