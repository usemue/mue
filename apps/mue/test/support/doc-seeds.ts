// The files every model seed starts from: a single file with its ID, a legacy file with none, a CRLF file, a
// multi-page document with a subpage, and two files holding one ID from before v2 (I6).
import { FakeDocs } from "./fake-docs.ts";

export function seedFiles(prefix = ""): Record<string, string> {
  const p = (x: string) => `docs/${prefix}${x}`;
  const id = (x: string) => `doc_${prefix.replace(/\W/g, "")}${x}`;
  return {
    [p("alpha.md")]: `---\nid: ${id("alpha")}\ntitle: Alpha\n---\nAlpha body.\n\nSecond paragraph.\n`,
    [p("legacy.md")]: "Legacy body with no front matter.\n\nAnother line.\n",
    [p("crlf.md")]: `---\r\nid: ${id("crlf")}\r\ntitle: Windows\r\n---\r\nLine one.\r\n\r\nLine two.\r\n`,
    [p("plan/index.md")]: `---\nid: ${id("plan")}\ntitle: Plan\ntags:\n  - planner\npages:\n  - file: one.md\n  - file: two.md\n    pages:\n      - file: two/sub.md\n---\n`,
    [p("plan/one.md")]: "---\ntitle: One\n---\nPage one.\n",
    [p("plan/two.md")]: "---\ntitle: Two\n---\nPage two.\n\nMore of two.\n",
    [p("plan/two/sub.md")]: "---\ntitle: Sub\n---\nA subpage.\n",
    [p("dup-a.md")]: `---\nid: ${id("dup")}\ntitle: Dup A\n---\nOne of two.\n`,
    [p("dup-b.md")]: `---\nid: ${id("dup")}\ntitle: Dup B\n---\nTwo of two.\n`,
  };
}

export const seedTargets = (prefix = "") => [`doc_${prefix.replace(/\W/g, "")}alpha`, `docs/${prefix}legacy.md`, `doc_${prefix.replace(/\W/g, "")}crlf`, `doc_${prefix.replace(/\W/g, "")}plan`, `doc_${prefix.replace(/\W/g, "")}dup`, `docs/${prefix}dup-b.md`];

export const fake = async () => ({ srv: new FakeDocs(seedFiles()), docs: seedTargets() });
