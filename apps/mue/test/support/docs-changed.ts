// The size of the Docs simulations (test/doc-session.test.ts, test/merge-safety.test.ts): full when the code they
// exercise changed, a tenth otherwise, so a pull request that has nothing to do with Docs does not wait for them.
const FILES = [
  "src/web/doc-session.ts", "src/domain/doc-pages.ts", "src/domain/line-merge.ts", "src/server/content.ts", "src/server/doc-verbs.ts",
  "src/server/doc-receipts.ts", "src/server/git.ts",
  "test/support/doc-gen.ts", "test/support/doc-model.ts", "test/support/doc-seeds.ts", "test/support/fake-docs.ts", "test/support/real-docs.ts",
];

/**
 * Whether any of `files` in `app`, as on disk, differs from the last pull request merged before HEAD: a branch's own
 * changes, or, on `main`, those just merged. True when git cannot say (a shallow clone).
 */
export function changed(app: string, files: string[]): boolean {
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: app, stderr: "ignore" });
    return p.exitCode === 0 ? p.stdout.toString() : "";
  };
  const base = git("log", "-1", "--first-parent", "--format=%H", "--grep=^Merge pull request #", "HEAD^").trim();
  if (!base) return true;
  const was = git("ls-tree", "--format=%(objectname)", base, "--", ...files), now = git("hash-object", "--", ...files);
  const set = (s: string) => s.split("\n").sort().join("\n");
  return set(was) !== set(now);
}

export const LONG = !!process.env["MUE_MODEL_LONG"];
export const DOCS_CHANGED = LONG || changed(`${import.meta.dir}/../..`, FILES);
