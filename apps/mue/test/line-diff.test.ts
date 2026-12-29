import { expect, test } from "bun:test";
import { diffLines, diffStats, hunks, parseUnifiedDiff } from "../src/web/line-diff.ts";

const render = (before: string, after: string) => diffLines(before, after).map((l) => (l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ") + l.text);

test("a changed line reads as a removal then an addition, with line numbers on both sides", () => {
  const d = diffLines("a\nb\nc\n", "a\nB\nc\n");
  expect(d.map((l) => [l.kind, l.text, l.old, l.new])).toEqual([
    ["same", "a", 1, 1], ["del", "b", 2, undefined], ["add", "B", undefined, 2], ["same", "c", 3, 3],
  ]);
  expect(diffStats(d)).toEqual({ added: 1, removed: 1 });
});

test("new files are all additions and deleted files all removals", () => {
  expect(render("", "x\ny")).toEqual(["+x", "+y"]);
  expect(render("x\ny\n", "")).toEqual(["-x", "-y"]);
  expect(render("same\n", "same\n")).toEqual([" same"]);
});

test("insertions keep the surrounding lines aligned", () => {
  expect(render("a\nb\nc\nd", "a\nb\nnew\nc\nd")).toEqual([" a", " b", "+new", " c", " d"]);
});

test("hunks keep three lines of context and split distant changes, like git diff", () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n");
  const after = before.replace("l2\n", "L2\n").replace("l18\n", "L18\n");
  const h = hunks(diffLines(before, after));
  expect(h.length).toBe(2);
  expect(h[0]).toMatchObject({ oldStart: 1, oldLines: 5, newStart: 1, newLines: 5 });
  expect(h[1]).toMatchObject({ oldStart: 15, oldLines: 6, newStart: 15, newLines: 6 });
  // Changes within six lines of each other share a hunk.
  expect(hunks(diffLines(before, before.replace("l5\n", "L5\n").replace("l10\n", "L10\n"))).length).toBe(1);
});

test("no changes, no hunks", () => {
  expect(hunks(diffLines("a\nb", "a\nb"))).toEqual([]);
});

test("git's unified diff parses into the hunks the config diff renders", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/mue-diff-`);
  const gitDiff = async (before: string, after: string) => {
    writeFileSync(`${dir}/a`, before);
    writeFileSync(`${dir}/b`, after);
    return Bun.$`git diff --no-index --no-color -- ${dir}/a ${dir}/b`.nothrow().quiet().text();
  };
  const before = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
  for (const after of [
    before.replace("l2\n", "L2\n").replace("l18\n", "L18\n"), // two hunks
    before.replace("l5\n", "l5\nnew\n"), // an insertion
    before.replace("l1\nl2\n", ""), // removals at the top
    "", // the file deleted
  ]) {
    expect(parseUnifiedDiff(await gitDiff(before, after))).toEqual(hunks(diffLines(before, after)));
  }
  // A new file, and a last line without a newline (git's "\ No newline" marker is not a line).
  expect(parseUnifiedDiff(await gitDiff("", "x\ny\n"))).toEqual(hunks(diffLines("", "x\ny\n")));
  expect(parseUnifiedDiff(await gitDiff("a\nb", "a\nc")).flatMap((h) => h.lines.map((l) => l.kind + l.text))).toEqual(["samea", "delb", "addc"]);
  expect(parseUnifiedDiff("")).toEqual([]);
});
