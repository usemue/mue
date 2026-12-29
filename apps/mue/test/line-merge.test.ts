// mergeLines and mergeDoc (src/domain/line-merge.ts), the Docs merge the server, the session and the model test's fake
// server share. Held to git merge-file by test/merge-safety.test.ts; these are its named cases.
import { expect, test } from "bun:test";
import { mergeDoc, mergeLines } from "../src/domain/line-merge.ts";
import { diffLines } from "../src/web/line-diff.ts";

test("mergeLines: changes to different lines both apply, the same change once, touching ones conflict", () => {
  // A merged save with typing in flight: sent S, the server merged M (S plus their edit), the editor has E (S plus
  // typing). Rebased: M plus the typing, never a conflict with the writer's own revision.
  const S = "# Rollout\n\nHello wor\n\nQ by them.\n", M = "# Rollout\n\nHello wor\n\nQ by them, edited.\n", E = "# Rollout\n\nHello world\n\nQ by them.\n";
  expect(mergeLines(S, M, E)).toBe("# Rollout\n\nHello world\n\nQ by them, edited.\n");
  expect(mergeLines("a\nb\nc\nd\n", "a\nB\nc\nd\n", "a\nB\nc\nD\n")).toBe("a\nB\nc\nD\n");
  expect(mergeLines("a\n", "a\nx\n", "a\nx\n")).toBe("a\nx\n");
  expect(mergeLines("a\nb\n", "a\nb\n", "z\na\nb\n")).toBe("z\na\nb\n");
  expect(mergeLines("a\nb\nc\n", "a\nB\nc\n", "a\nb\nC\n")).toBeNull();
  expect(mergeLines("p\n", "p one\n", "p two\n")).toBeNull();
  // Two insertions at the end of a file that ends in a line break are at one place: a conflict, as in git.
  expect(mergeLines("A\nB\n", "A\nB\n\nC\n", "A\nB\nBeta\n")).toBeNull();
  // An insertion inside a run of blank lines could sit anywhere in it: next to another change there, a conflict.
  expect(mergeLines("x\n\n\n\ny\n", "x\n\n\n\n\ny\n", "x\n\n\n\nY\n")).toBeNull();
  // Paragraphs a blank line apart merge.
  expect(mergeLines("P1\n\nP2\n", "P1 edited\n\nP2\n", "P1\n\nP2 edited\n")).toBe("P1 edited\n\nP2 edited\n");
});

test("mergeLines aligns as diffLines does: past the size cap a side is one replaced range, still merged with lines apart", () => {
  const base = Array.from({ length: 2_200 }, (_, i) => `line ${i}`);
  const ours = base.map((l, i) => (i < 2_100 ? `${l} ours` : l));
  const theirs = base.map((l, i) => (i === 2_150 ? `${l} theirs` : l));
  expect(diffLines(base.join("\n"), ours.join("\n")).slice(0, 2).map((l) => l.kind)).toEqual(["del", "del"]);
  expect(mergeLines(base.join("\n"), ours.join("\n"), theirs.join("\n"))).toBe(ours.map((l, i) => (i === 2_150 ? `${l} theirs` : l)).join("\n"));
});

test("mergeDoc merges the front matter and the body each on its own: a title change and typing on line 1 always merge", () => {
  const base = "---\nid: doc_x\ntitle: Old\n---\nFirst line.\n";
  expect(mergeDoc(base, "---\nid: doc_x\ntitle: New\n---\nFirst line.\n", "---\nid: doc_x\ntitle: Old\n---\nFirst line, typed.\n")).toBe("---\nid: doc_x\ntitle: New\n---\nFirst line, typed.\n");
  // An ID the server inserted, and typing at the top of the body.
  expect(mergeDoc("First words.\n", "---\nid: doc_x\n---\nFirst words.\n", "First words.\nMore.\n")).toBe("---\nid: doc_x\n---\nFirst words.\nMore.\n");
  // CRLF files merge as CRLF.
  expect(mergeDoc("---\r\ntitle: A\r\n---\r\nB\r\n", "---\r\ntitle: Z\r\n---\r\nB\r\n", "---\r\ntitle: A\r\n---\r\nB!\r\n")).toBe("---\r\ntitle: Z\r\n---\r\nB!\r\n");
  // Two titles in the front matter compete: a conflict.
  expect(mergeDoc(base, base.replace("Old", "One"), base.replace("Old", "Two"))).toBeNull();
});

test("splitFront closes the front matter at the first delimiter, an empty one too (gate #14)", async () => {
  const { splitFront } = await import("../src/domain/doc-pages.ts");
  expect(splitFront("---\n---\nKeep me\n\n---\nAfter\n")).toEqual({ front: "---\n---\n", body: "Keep me\n\n---\nAfter\n" });
  expect(splitFront("---\ntitle: A\n---\nBody\n\n---\nRule\n")).toEqual({ front: "---\ntitle: A\n---\n", body: "Body\n\n---\nRule\n" });
  expect(splitFront("---\r\n---\r\nX\r\n")).toEqual({ front: "---\r\n---\r\n", body: "X\r\n" });
  expect(splitFront("No front.\n---\n")).toEqual({ front: "", body: "No front.\n---\n" });
});
