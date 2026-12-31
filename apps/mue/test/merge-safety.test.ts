// The merge safety test (plan r4, step 2): mergeLines is held to `git merge-file`, the merge every other path uses.
// For (base, ours, theirs) triples from the model test's edit generator: whenever mergeLines merges cleanly, git does
// too, with the same bytes. Where mergeLines conflicts and git is clean, it is only more cautious: allowed, and counted.
// mergeDoc (the Docs merge: front matter and body each by mergeLines) is held to git region by region.
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { splitFront } from "../src/domain/doc-pages.ts";
import { mergeDoc, mergeLines } from "../src/domain/line-merge.ts";
import { edits, file, rng } from "./support/doc-gen.ts";
import { DOCS_CHANGED, LONG } from "./support/docs-changed.ts";

const TRIPLES = Number(process.env["MUE_MERGE_TRIPLES"] ?? (LONG ? 50_000 : DOCS_CHANGED ? 5000 : 500));

async function gitMerge(dir: string, base: string, ours: string, theirs: string): Promise<string | null> {
  writeFileSync(`${dir}/base`, base);
  writeFileSync(`${dir}/ours`, ours);
  writeFileSync(`${dir}/theirs`, theirs);
  const p = Bun.spawn(["git", "merge-file", "-p", `${dir}/ours`, `${dir}/base`, `${dir}/theirs`], { stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return code === 0 ? out : null;
}

test(`mergeLines merges cleanly only where git merge-file does, with the same bytes (${TRIPLES} triples)`, async () => {
  const root = `${process.env["TMPDIR"] ?? "/tmp"}/mue-merge-safety-${process.pid}`;
  const lanes = 8;
  let clean = 0, cautious = 0, both = 0;
  const mismatches: unknown[] = [];
  try {
    await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
      const dir = `${root}/${lane}`;
      mkdirSync(dir, { recursive: true });
      for (let i = lane; i < TRIPLES; i += lanes) {
        const r = rng(1000 + i);
        const base = file(r);
        const ours = edits(r, base), theirs = edits(r, base);
        const mine = mergeLines(base, ours, theirs);
        const git = await gitMerge(dir, base, ours, theirs);
        if (mine !== null) {
          clean++;
          if (git !== mine) mismatches.push({ seed: 1000 + i, base, ours, theirs, mine, git });
        } else if (git !== null) cautious++;
        else both++;
        // mergeDoc, region by region: each region's clean merge is git's merge of that region.
        const doc = mergeDoc(base, ours, theirs);
        if (doc !== null) {
          const [b, o, t] = [splitFront(base), splitFront(ours), splitFront(theirs)];
          const front = await gitMerge(dir, b.front, o.front, t.front);
          const body = await gitMerge(dir, b.body, o.body, t.body);
          // A body never starts on the closing `---` of front matter that lost its line break (gate 33 #3).
          const joined = front !== null && body !== null ? front + (front && body && !front.endsWith("\n") ? (front.includes("\r\n") ? "\r\n" : "\n") : "") + body : null;
          if (joined === null || joined !== doc) mismatches.push({ seed: 1000 + i, region: true, base, ours, theirs, doc, front, body });
        }
      }
    }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log(`merge safety: ${TRIPLES} triples; mergeLines clean ${clean}, conflicts where git is clean ${cautious}, both conflict ${both}`);
  expect(mismatches.slice(0, 3)).toEqual([]);
  expect(clean).toBeGreaterThan(TRIPLES / 4);
}, 300_000);
