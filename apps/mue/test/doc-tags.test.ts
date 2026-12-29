// Docs facets (src/domain/doc-tags.ts) and the page-tree operations of the docs.pages verb (src/domain/doc-pages.ts).
import { describe, expect, test } from "bun:test";
import { addEntry, freeFile, moveEntry, pageStem, removeEntry, type PageEntry } from "../src/domain/doc-pages.ts";
import { facetGroups, passes, selection, type TagGroupDecl } from "../src/domain/doc-tags.ts";

const docs = [
  { tags: ["garden", "maturity:review", "project:spring-launch", "confidentiality:internal"] },
  { tags: ["planner", "maturity:review", "project:spring-launch", "confidentiality:restricted"] },
  { tags: ["maturity:draft", "project:spring-launch"] },
  { tags: ["people", "maturity:draft", "project:seed-library"] },
  { tags: ["garden", "maturity:approved", "project:seed-library"] },
  { tags: ["handbook"] },
];
const shown = (filters: string[], decls: TagGroupDecl[] = []) => docs.filter((d) => passes(d.tags, selection(filters, decls))).length;
const rail = (filters: string[], decls: TagGroupDecl[] = []) => facetGroups(docs, docs, selection(filters, decls), decls).map((g) => [g.label, g.values.map((v) => `${v.label}${v.on ? "*" : ""} ${v.count}`)]);

describe("facets", () => {
  test("AND across groups, OR within one; Not set and untagged", () => {
    expect(shown(["maturity:draft", "maturity:review", "project:spring-launch"])).toBe(3);
    expect(shown(["maturity:approved", "project:spring-launch"])).toBe(0);
    expect(shown(["maturity:"])).toBe(1);
    expect(shown(["untagged"])).toBe(1);
    expect(shown(["garden"])).toBe(2);
    expect(shown([])).toBe(6);
  });

  test("counts follow the other groups' filters, never their own", () => {
    expect(rail(["maturity:draft"])).toEqual([
      ["Confidentiality", ["internal 0", "restricted 0", "Not set 2"]],
      ["Maturity", ["approved 1", "draft* 2", "review 2", "Not set 1"]],
      ["Project", ["seed-library 1", "spring-launch 1", "Not set 0"]],
      ["Tags", ["garden 0", "handbook 0", "people 1", "planner 0", "Not set 1"]],
    ]);
  });

  test("declared groups and values come first, in their order; the rest A–Z; Tags and Not set last", () => {
    const decls = [{ group: "maturity", values: ["draft", "review", "approved"] }, { group: "project", label: "Projects" }];
    expect(rail([], decls).map(([label, values]) => [label, (values as string[]).map((v) => v.split(" ")[0])])).toEqual([
      ["Maturity", ["draft", "review", "approved", "Not"]],
      ["Projects", ["seed-library", "spring-launch", "Not"]],
      ["Confidentiality", ["internal", "restricted", "Not"]],
      ["Tags", ["garden", "handbook", "people", "planner", "Not"]],
    ]);
    // Chosen values group in the rail's order too.
    expect([...selection(["confidentiality:internal", "project:x", "maturity:draft"], decls).keys()]).toEqual(["maturity", "project", "confidentiality"]);
  });

  test("a chosen value nobody has any more still shows, with 0 (its group's counts ignore its own filter)", () => {
    expect(rail(["maturity:retired"])[1]).toEqual(["Maturity", ["approved 1", "draft 2", "retired* 0", "review 2", "Not set 1"]]);
  });
});

describe("page tree", () => {
  const tree: PageEntry[] = [{ file: "overview.md" }, { file: "architecture.md", pages: [{ file: "architecture/sensors.md" }, { file: "architecture/data.md" }] }, { file: "rollout.md" }];

  // v2 (I4): the server computes these from index.md at HEAD; the web sends the intent with file anchors.
  test("add a page at the top level, after a page, or as a subpage in its parent's folder", () => {
    const taken = new Set(["overview.md", "architecture.md", "architecture/sensors.md", "architecture/data.md", "rollout.md"]);
    expect(freeFile(taken, pageStem("Rollout", null))).toBe("rollout-2.md");
    const file = freeFile(taken, pageStem("Data model", "architecture.md"));
    expect(file).toBe("architecture/data-model.md");
    expect(addEntry(tree, file, { parent: "architecture.md" })![1]!.pages!.at(-1)).toEqual({ file: "architecture/data-model.md" });
    expect(addEntry(tree, "x.md", { after: "overview.md" })!.map((e) => e.file)).toEqual(["overview.md", "x.md", "architecture.md", "rollout.md"]);
    expect(addEntry(tree, "x.md", { after: "gone.md" })).toBeNull();
    expect(tree[1]!.pages!.length).toBe(2);
    expect(freeFile(new Set(["page.md", "page-2.md"]), "")).toBe("page-3.md");
  });

  test("move before, after or inside another page, never into itself; a gone anchor is null", () => {
    expect(moveEntry(tree, "overview.md", { after: "architecture.md" })).toEqual([tree[1]!, tree[0]!, tree[2]!]);
    expect((moveEntry(tree, "architecture/data.md", { before: "architecture/sensors.md" }) as PageEntry[])[1]!.pages!.map((e) => e.file)).toEqual(["architecture/data.md", "architecture/sensors.md"]);
    expect((moveEntry(tree, "rollout.md", { before: "overview.md" }) as PageEntry[]).map((e) => e.file)).toEqual(["rollout.md", "overview.md", "architecture.md"]);
    expect((moveEntry(tree, "overview.md", { into: "rollout.md" }) as PageEntry[]).at(-1)).toEqual({ file: "rollout.md", pages: [{ file: "overview.md" }] });
    expect(moveEntry(tree, "architecture.md", { into: "architecture/data.md" })).toBe("noop");
    expect(moveEntry(tree, "overview.md", { after: "overview.md" })).toBe("noop");
    expect(moveEntry(tree, "overview.md", { before: "architecture.md" })).toBe("noop");
    expect(moveEntry(tree, "overview.md", { before: "gone.md" })).toBeNull();
  });

  test("remove a page with its subpages", () => {
    const r = removeEntry(tree, "architecture.md");
    expect(r.removed).toEqual(["architecture.md", "architecture/sensors.md", "architecture/data.md"]);
    expect(r.tree.map((e) => e.file)).toEqual(["overview.md", "rollout.md"]);
  });

  // The conversion's unit tests moved to the docs.pages verb (test/docs-verbs.test.ts, "conversion").
});
