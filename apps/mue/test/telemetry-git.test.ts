// Fix ancestry in the caller's checkout (plan D2): linear and branched history, unknown commits, outside a checkout.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkoutRoot, fixesForRelease, isAncestor, releasesContaining, resolveCommit } from "../src/cli/telemetry-git.ts";
import { fakeCheckout } from "./support/git-checkout.ts";

test("ancestry: linear, branched, unknown, outside a checkout", () => {
  const { dir, sha } = fakeCheckout();
  expect(checkoutRoot(dir)).toBeTruthy();
  expect(isAncestor(sha.c2, sha.c3, dir)).toBe("yes");
  expect(isAncestor(sha.c2, sha.c2, dir)).toBe("yes");
  expect(isAncestor(sha.c2, sha.c1, dir)).toBe("no");
  expect(isAncestor(sha.c2, sha.b1, dir)).toBe("no");
  expect(isAncestor("f".repeat(40), sha.c3, dir)).toBe("unknown");
  expect(isAncestor("--help", sha.c3, dir)).toBe("unknown");
  expect(fixesForRelease([{ issue: "ei_a", sha: sha.c2 }, { issue: "ei_b", sha: sha.c3 }, { issue: "ei_c", sha: "e".repeat(40) }], sha.c3, dir)).toEqual({ fixes: ["ei_a", "ei_b"], unknown: ["ei_c"] });
  expect(releasesContaining(sha.c2, [{ version: "v1", sha: sha.c1 }, { version: "v2", sha: sha.c3 }, { version: "vb", sha: sha.b1 }, { version: "v0", sha: null }], dir)).toEqual({ containing: ["v2"], unknown: ["v0"] });
  expect(resolveCommit("HEAD", dir)).toBe(sha.c3);
  expect(resolveCommit(sha.c2.slice(0, 8), dir)).toBe(sha.c2);
  expect(resolveCommit("nope", dir)).toBeNull();
  const outside = mkdtempSync(`${tmpdir()}/mue-nogit-`);
  expect(checkoutRoot(outside)).toBeNull();
});
