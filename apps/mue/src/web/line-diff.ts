/** A line-level diff for the configuration editor, shaped like `git diff`: hunks of changes with context. */

import { align, type DiffLine } from "../domain/line-merge.ts";

export type { DiffLine };
export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: DiffLine[] };

const split = (s: string): string[] => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

/** Every line of `after` against `before`, in order, by longest common subsequence (the one LCS, shared with the Docs merge). */
export const diffLines = (before: string, after: string): DiffLine[] => align(split(before), split(after));

/** Group a diff into hunks with `context` unchanged lines around each change, as `git diff` does. */
export function hunks(lines: DiffLine[], context = 3): Hunk[] {
  const out: Hunk[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === "same") { i++; continue; }
    const start = Math.max(0, i - context);
    let end = i;
    // Extend while the next change is within two contexts of this one.
    for (let k = i; k < lines.length; k++) {
      if (lines[k]!.kind !== "same") end = k;
      else if (k - end > context * 2) break;
    }
    const slice = lines.slice(start, Math.min(lines.length, end + context + 1));
    // Where the hunk starts in each file: the first line it holds from that file, or the line before.
    const oldStart = slice.find((l) => l.old)?.old ?? (lines.slice(0, start).findLast((l) => l.old)?.old ?? 0);
    const newStart = slice.find((l) => l.new)?.new ?? (lines.slice(0, start).findLast((l) => l.new)?.new ?? 0);
    out.push({
      oldStart, newStart,
      oldLines: slice.filter((l) => l.kind !== "add").length,
      newLines: slice.filter((l) => l.kind !== "del").length,
      lines: slice,
    });
    i = end + context + 1;
  }
  return out;
}

export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const l of lines) l.kind === "add" ? added++ : l.kind === "del" && removed++;
  return { added, removed };
}

/** The hunks of a one-file unified diff, as `git diff` prints it (the server's docs.diff), in the shape `hunks` makes. */
export function parseUnifiedDiff(text: string): Hunk[] {
  const out: Hunk[] = [];
  let h: Hunk | undefined, o = 0, n = 0;
  for (const line of text.split("\n")) {
    const at = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (at) {
      const [oldStart, oldLines, newStart, newLines] = [Number(at[1]), Number(at[2] ?? 1), Number(at[3]), Number(at[4] ?? 1)];
      h = { oldStart, oldLines, newStart, newLines, lines: [] };
      out.push(h);
      // An empty side names the line before the hunk, so its first line would be the next one.
      o = oldLines ? oldStart : oldStart + 1;
      n = newLines ? newStart : newStart + 1;
    } else if (h && line[0] === " ") h.lines.push({ kind: "same", text: line.slice(1), old: o++, new: n++ });
    else if (h && line[0] === "-") h.lines.push({ kind: "del", text: line.slice(1), old: o++ });
    else if (h && line[0] === "+") h.lines.push({ kind: "add", text: line.slice(1), new: n++ });
  }
  return out;
}
