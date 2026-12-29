// The model test's edit generator (plan r4, step 5), shared with the merge safety test: seeded Markdown files with or
// without front matter, LF or CRLF, and the edits people and agents make to them: on line 1, next to the front
// matter, inside it, and anywhere in the body. Lines come from a small vocabulary, so edits collide often.

/** A small, fast, seeded PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}
export type Rng = ReturnType<typeof rng>;

const WORDS = ["Alpha", "Beta", "Gamma", "Delta", "plant", "the", "orchard", "first", "sensors", "report", "moisture", "budget", "rollout", "- item", "> quote", "## Heading", "", ""];

export const line = (r: Rng) => (r.chance(0.2) ? "" : Array.from({ length: 1 + r.int(4) }, () => r.pick(WORDS)).join(" ").trim());

/** A file: optional front matter (title, tags, maybe an ID), then a body of a few lines. */
export function file(r: Rng, opts: { crlf?: boolean; front?: boolean; id?: string | null } = {}): string {
  const eol = opts.crlf ?? r.chance(0.15) ? "\r\n" : "\n";
  const front = opts.front ?? r.chance(0.7);
  const lines: string[] = [];
  if (front) {
    lines.push("---");
    if (opts.id ?? r.chance(0.5)) lines.push(`id: ${opts.id ?? "doc_gen" + r.int(1000)}`);
    lines.push(`title: ${r.pick(WORDS) || "Untitled"}`);
    if (r.chance(0.5)) lines.push("tags:", `  - ${r.pick(["garden", "maturity:draft", "planner"])}`);
    lines.push("---");
  }
  const n = r.int(8);
  for (let i = 0; i < n; i++) lines.push(line(r));
  return lines.join(eol) + (r.chance(0.9) ? eol : "");
}

/** Where an edit lands: line 1, next to the front matter, inside it, or anywhere. */
export type Where = "line1" | "nextToFront" | "inFront" | "anywhere" | "end";

/** One edit to `text`, keeping its dominant line ending. */
export function edit(r: Rng, text: string, where: Where = r.pick(["line1", "nextToFront", "inFront", "anywhere", "anywhere", "anywhere", "end"])): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  let at: number;
  switch (where) {
    case "line1": at = 0; break;
    case "nextToFront": at = close >= 0 ? close + 1 : 0; break;
    case "inFront": at = close > 1 ? 1 + r.int(close - 1) : 0; break;
    case "end": at = Math.max(0, lines.length - 1); break;
    default: at = r.int(Math.max(1, lines.length));
  }
  const op = r.pick(["insert", "insert", "replace", "replace", "delete"] as const);
  const inFront = close >= 0 && at > 0 && at < close;
  const fresh = inFront ? `${r.pick(["title", "note", "owner"])}: ${r.pick(WORDS) || "x"}` : line(r);
  if (op === "insert") lines.splice(at, 0, fresh);
  // The front matter's fences stay: an edit never turns a file's front matter into body text by accident.
  else if (lines[at] === "---" && (at === 0 || at === close)) lines.splice(at + 1, 0, fresh);
  else if (op === "replace") lines[at] = fresh;
  else lines.splice(at, 1);
  return lines.join(eol);
}

/** A few edits in a row. */
export function edits(r: Rng, text: string, n = 1 + r.int(3)): string {
  let t = text;
  for (let i = 0; i < n; i++) t = edit(r, t);
  return t;
}
