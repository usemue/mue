// I4/I9: the Docs web sends only intent. It never calls docs.batch, never renders or parses YAML front matter (only
// splitFront, the one splitter), and never builds a `pages:` tree: the workspace files are grepped for it. Not all of
// src/web: project-board.ts and project-plan.ts edit project YAML on purpose.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const web = join(import.meta.dir, "../src/web");
function files(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { if (p.endsWith("doc-editor")) walk(p); continue; }
      const rel = p.slice(web.length + 1);
      if (/^doc-[^/]*\.ts$/.test(rel) || rel.startsWith("doc-editor/") || /^pages\/docs[^/]*\.tsx$/.test(rel)) out.push(rel);
    }
  };
  walk(web);
  walk(join(web, "pages"));
  return [...new Set(out)];
}

test("the Docs web files never call docs.batch, render or parse YAML, or import yaml", () => {
  const list = files();
  expect(list).toContain("doc-session.ts");
  expect(list).toContain("doc-editor/gfm.ts");
  const bad = list.flatMap((rel) => {
    const text = readFileSync(join(web, rel), "utf8");
    return [/docs\.batch/, /\brenderDoc\b/, /\btoYaml\b/, /from\s+["']yaml["']/, /import\(["']yaml["']\)/, /\bparseDoc\b/, /\bsetFront\b/].filter((re) => re.test(text)).map((re) => `${rel}: ${re}`);
  });
  expect(bad).toEqual([]);
});
