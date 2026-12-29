// Fix ancestry where the checkout is (ADR 0018, plan D2): the server never clones app repositories, so
// `mue telemetry release` and `mue errors resolve --in <sha>` decide "does this release contain the fix" here, with
// `git merge-base --is-ancestor` in the caller's checkout, and send the server the answer.
import { COMMIT_SHA } from "../telemetry/protocol.ts";

export type Ancestry = "yes" | "no" | "unknown";

function git(args: string[], cwd: string | undefined): { code: number; out: string } {
  // The live environment: Bun hands a child the one the process started with unless told, and the CLI's trace (D13)
  // is exported into `process.env` after start.
  const p = Bun.spawnSync(["git", ...args], { ...(cwd ? { cwd } : {}), env: process.env, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString().trim() };
}

/** The checkout's top folder, or null outside a Git work tree. */
export function checkoutRoot(cwd?: string): string | null {
  const r = git(["rev-parse", "--show-toplevel"], cwd);
  return r.code === 0 && r.out ? r.out : null;
}

/** Whether `sha` names a commit this checkout has. */
export function knownCommit(sha: string, cwd?: string): boolean {
  return COMMIT_SHA.test(sha) && git(["cat-file", "-e", `${sha}^{commit}`], cwd).code === 0;
}

/** Is `fix` an ancestor of (or equal to) `release`? `unknown` when either commit is missing here. */
export function isAncestor(fix: string, release: string, cwd?: string): Ancestry {
  if (!knownCommit(fix, cwd) || !knownCommit(release, cwd)) return "unknown";
  const r = git(["merge-base", "--is-ancestor", fix, release], cwd);
  return r.code === 0 ? "yes" : r.code === 1 ? "no" : "unknown";
}

/** Registering a release: which resolved-by-SHA issues its commit contains (and which fixes this checkout lacks). */
export function fixesForRelease(resolved: { issue: string; sha: string }[], releaseSha: string, cwd?: string): { fixes: string[]; unknown: string[] } {
  const fixes: string[] = [];
  const unknown: string[] = [];
  for (const r of resolved) {
    const a = isAncestor(r.sha, releaseSha, cwd);
    if (a === "yes") fixes.push(r.issue);
    else if (a === "unknown") unknown.push(r.issue);
  }
  return { fixes, unknown };
}

/** Resolving in a commit: which registered releases already contain it (and which this checkout cannot judge). */
export function releasesContaining(fixSha: string, releases: { version: string; sha: string | null }[], cwd?: string): { containing: string[]; unknown: string[] } {
  const containing: string[] = [];
  const unknown: string[] = [];
  for (const r of releases) {
    if (!r.sha) {
      unknown.push(r.version);
      continue;
    }
    const a = isAncestor(fixSha, r.sha, cwd);
    if (a === "yes") containing.push(r.version);
    else if (a === "unknown") unknown.push(r.version);
  }
  return { containing, unknown };
}

/** A full SHA for what the caller typed (`HEAD`, a short SHA), or null when this checkout does not have it. */
export function resolveCommit(ref: string, cwd?: string): string | null {
  const r = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
  return r.code === 0 && COMMIT_SHA.test(r.out) ? r.out : null;
}
