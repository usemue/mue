// Line alignment and three-way merges by lines, shared by the server's stale-base merge of `docs/**/*.md`, the Docs
// session's answer step (web/doc-session.ts) and the diff view (web/line-diff.ts): one LCS, so the client, the model
// test's fake server and the server merge by one function. `test/merge-safety.test.ts` holds mergeLines to
// `git merge-file`: when it merges cleanly, git does too, with the same bytes.
import { joinFront, splitFront } from "./doc-pages.ts";

export type DiffLine = { kind: "same" | "add" | "del"; text: string; old?: number; new?: number };

/** Past this many cells the middle is not aligned line by line: it is one replaced range. */
const ALIGN_CAP = 4_000_000;

/** Lines `b` against lines `a`, in order, by longest common subsequence: the one alignment the diff and the merge use. */
export function align(a: string[], b: string[]): DiffLine[] {
  // Trim the common head and tail so the table only covers the changed middle.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail), bm = b.slice(head, b.length - tail);
  const middle: DiffLine["kind"][] = [];
  if (am.length * bm.length > ALIGN_CAP) {
    middle.push(...am.map(() => "del" as const), ...bm.map(() => "add" as const));
  } else {
    const w = bm.length + 1;
    const lcs = new Uint32Array((am.length + 1) * w);
    for (let i = am.length - 1; i >= 0; i--)
      for (let j = bm.length - 1; j >= 0; j--)
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < am.length || j < bm.length) {
      if (i < am.length && j < bm.length && am[i] === bm[j]) { middle.push("same"); i++; j++; }
      // On a tie, remove before adding, as git does.
      else if (i < am.length && (j === bm.length || lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) { middle.push("del"); i++; }
      else { middle.push("add"); j++; }
    }
  }
  const out: DiffLine[] = [];
  let o = 0, n = 0;
  const same = () => { out.push({ kind: "same", text: a[o]!, old: ++o, new: ++n }); };
  for (let k = 0; k < head; k++) same();
  for (const kind of middle) {
    if (kind === "same") same();
    else if (kind === "del") out.push({ kind, text: a[o]!, old: ++o });
    else out.push({ kind, text: b[n]!, new: ++n });
  }
  for (let k = 0; k < tail; k++) same();
  return out;
}

/** The changes from `base` to `next` as line ranges of `base` ([start, end)) and the lines that replace them. */
function changes(base: string[], next: string[]): Change[] {
  const out: Change[] = [];
  // `at`: the base lines before the current line (a line's `old` is its 1-based number in base).
  let at = 0, open: Change | null = null;
  for (const l of align(base, next)) {
    if (l.kind === "same") { open = null; at = l.old!; continue; }
    if (!open) out.push((open = { start: at, end: at, lines: [] }));
    if (l.kind === "del") open.end = at = l.old!;
    else open.lines.push(l.text);
  }
  return out;
}

type Change = { start: number; end: number; lines: string[] };

/**
 * The base lines a change could sit at: an insertion, or the lines a change deletes, next to equal lines (a run of
 * blank lines) can slide along them and still say the same thing, and git's diff may place it anywhere there.
 */
function reach(b: string[], c: Change): { lo: number; hi: number } {
  let lo = c.start, hi = c.end;
  if (c.start === c.end && c.lines.length) {
    // An insertion: rotate it up while its last line equals the line above, down while its first equals the line below.
    let l = [...c.lines], p = c.start;
    while (p > 0 && l[l.length - 1] === b[p - 1]) { l = [b[p - 1]!, ...l.slice(0, -1)]; p--; }
    lo = p;
    l = [...c.lines]; p = c.start;
    while (p < b.length && l[0] === b[p]) { l = [...l.slice(1), b[p]!]; p++; }
    hi = p;
  } else if (c.end > c.start) {
    // A deletion, or the deleted part of a replacement: slide the deleted range along equal lines.
    let s0 = c.start, e0 = c.end;
    while (s0 > 0 && b[s0 - 1] === b[e0 - 1]) { s0--; e0--; }
    lo = s0;
    s0 = c.start; e0 = c.end;
    while (e0 < b.length && b[s0] === b[e0]) { s0++; e0++; }
    hi = e0;
  }
  return { lo, hi };
}

/**
 * A three-way merge by lines, like `git merge-file`: `ours` and `theirs` both start from `base`; changes to different
 * lines both apply, the same change applies once, and changes that touch or overlap differently are a conflict (null).
 * A change that could sit anywhere along a run of equal lines claims all of it, so this never merges what git would
 * not, whichever place git's diff picks (test/merge-safety.test.ts).
 */
export function mergeLines(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const b = lines(base);
  const x = changes(b, lines(ours)), y = changes(b, lines(theirs));
  for (const cx of x) {
    const rx = reach(b, cx);
    for (const cy of y) {
      const ry = reach(b, cy);
      const same = cx.start === cy.start && cx.end === cy.end && cx.lines.join("") === cy.lines.join("");
      if (!same && (rx.lo !== cx.start || rx.hi !== cx.end || ry.lo !== cy.start || ry.hi !== cy.end) && ry.lo <= rx.hi && rx.lo <= ry.hi) return null;
    }
  }
  return mergeChanges(b, x, y);
}

function mergeChanges(b: string[], x: Change[], y: Change[]): string | null {
  const all = [...x.map((c) => ({ ...c, side: 0 })), ...y.map((c) => ({ ...c, side: 1 }))].sort((p, q) => p.start - q.start || p.end - q.end);
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k < all.length;) {
    // A group: changes whose ranges overlap or touch, from either side.
    let end = all[k]!.end;
    const group = [all[k++]!];
    while (k < all.length && all[k]!.start <= end) { end = Math.max(end, all[k]!.end); group.push(all[k++]!); }
    const start = group[0]!.start;
    const apply = (side: number) => {
      const lines: string[] = [];
      let p = start;
      for (const c of group.filter((g) => g.side === side)) { lines.push(...b.slice(p, c.start), ...c.lines); p = c.end; }
      return [...lines, ...b.slice(p, end)];
    };
    const sides = new Set(group.map((g) => g.side));
    let merged: string[];
    if (sides.size === 1) merged = apply(group[0]!.side);
    else {
      const [l, r] = [apply(0), apply(1)];
      if (l.join("") !== r.join("")) return null;
      merged = l;
    }
    out.push(...b.slice(at, start), ...merged);
    at = end;
  }
  out.push(...b.slice(at));
  return out.join("");
}

/**
 * A text's lines, each with its line break (the last one may have none), as git sees them: so an insertion at the end
 * of a file that ends in a line break is one place, never two around an empty last "line".
 */
const lines = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/**
 * A three-way merge of a Markdown file, region by region: the front matter and the body (splitFront) each merge by
 * mergeLines, so a change in one region (a title) and typing in the other (the body) always merge. Null when either
 * region conflicts.
 */
export function mergeDoc(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const [b, o, t] = [splitFront(base), splitFront(ours), splitFront(theirs)];
  const front = mergeLines(b.front, o.front, t.front);
  const body = mergeLines(b.body, o.body, t.body);
  // The one join rule: a body never starts on a closing `---` that lost its line break (gate 33 #3).
  return front === null || body === null ? null : joinFront(front, body);
}
