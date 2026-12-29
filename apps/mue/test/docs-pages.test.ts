// Multi-page documents (Docs, slice 1): a folder with index.md (id, title, tags, pages:) and one .md per page. A page
// gets no ID; editing a page writes only that page; the library lists the document once, with its page count, last
// writer and search snippets naming the page; a single file becomes a folder in one revision; the folder's history
// names the pages each revision touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { rmSync } from "node:fs";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { pageEntries, parseDoc, renderDoc } from "../src/domain/doc-pages.ts";
import { makeCtx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import * as docVerbs from "../src/server/doc-verbs.ts";
import { freeFile, pageStem } from "../src/domain/doc-pages.ts";

// The files as v1's web assembled them (a client-made page list), kept to prove the server's own guards on docs.batch
// and docs.write; the web now sends intents to the verbs (doc-verbs.ts).
const indexText = (meta: Record<string, unknown>, changes: Record<string, unknown>) => renderDoc({ ...meta, ...changes }, "");
const pageText = (title: string, body = "") => renderDoc({ title }, body);
const convert = (path: string, rev: number, title = "Second") => docVerbs.changePages(env.ctx, ada, { path, change: { op: "add", title }, bases: { [path.split("/").pop()!]: rev } });

let env: TestEnv;
let ada: Actor;
let claude: Actor;
beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
});
afterAll(() => env.close());

const fm = (meta: string, body = "") => `---\n${meta}\n---\n${body}`;
const INDEX = fm(`id: doc_springplan\ntitle: Spring launch plan\ntags:\n  - planner\n  - maturity:review\n  - project:spring-launch\npages:\n  - file: overview.md\n  - file: architecture.md\n    pages:\n      - file: architecture/data-model.md\n  - file: rollout.md`);

async function makeSpring() {
  return content.writeBatch(env.ctx, ada, { message: "Spring launch plan", files: {
    "docs/spring/index.md": { text: INDEX, base: null },
    "docs/spring/overview.md": { text: fm("title: Overview", "# Overview\n\nWe plant the orchard first.\n"), base: null },
    "docs/spring/architecture.md": { text: fm("title: Architecture", "Sensors report soil moisture.\n"), base: null },
    "docs/spring/architecture/data-model.md": { text: fm("title: Data model", "| field | type |\n| --- | --- |\n| id | text |\n"), base: null },
    "docs/spring/rollout.md": { text: fm("title: Rollout", "Line one.\n\nLine two.\n"), base: null },
  } });
}

describe("multi-page documents", () => {
  test("pages get no ID; the document reads as a tree at one revision", async () => {
    const made = await makeSpring();
    const page = await content.readDoc(env.ctx, ada, "docs/spring/overview.md");
    expect(page.text).toBe(fm("title: Overview", "# Overview\n\nWe plant the orchard first.\n"));
    expect(page.id).toBeNull();
    // Any of its paths opens the document: the folder, its index.md or a page.
    for (const p of ["docs/spring", "docs/spring/", "docs/spring/index.md", "docs/spring/architecture/data-model.md"]) {
      const d = await content.readDocument(env.ctx, ada, p);
      expect(d.path).toBe("docs/spring/index.md");
    }
    const d = await content.readDocument(env.ctx, ada, "docs/spring/rollout.md");
    expect(d).toMatchObject({ folder: "docs/spring", id: "doc_springplan", title: "Spring launch plan", rev: made.rev, can: { edit: true }, became: null });
    expect(d.tags).toEqual(["planner", "maturity:review", "project:spring-launch"]);
    const shape = (list: content.PageNode[]): unknown[] => list.map((p) => [p.path, p.title, shape(p.pages)]);
    expect(shape(d.pages)).toEqual([
      ["docs/spring/overview.md", "Overview", []],
      ["docs/spring/architecture.md", "Architecture", [["docs/spring/architecture/data-model.md", "Data model", []]]],
      ["docs/spring/rollout.md", "Rollout", []],
    ]);
    expect(d.pages[2]!.text).toContain("Line two.");
    // A single file is a one-page document.
    await content.writeDoc(env.ctx, ada, { path: "docs/onboarding.md", text: "# Onboarding\n\nWelcome.\n", tags: ["handbook"] });
    const single = await content.readDocument(env.ctx, ada, "docs/onboarding.md");
    expect(single).toMatchObject({ path: "docs/onboarding.md", folder: null, title: "Onboarding" });
    expect(single.pages.map((p) => p.path)).toEqual(["docs/onboarding.md"]);
  });

  test("editing a page writes only that page; CLI writes and patches on a page keep it a page", async () => {
    const before = await content.readDocument(env.ctx, ada, "docs/spring/index.md");
    const base = `r${before.rev}`;
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/spring/rollout.md", text: fm("title: Rollout", "Line one, edited.\n\nLine two.\n"), base_rev: base });
    expect(w.merged).toBe(false);
    const log = await (await content.workspace(env.ctx)).logFiles("docs/spring/", 1);
    expect(log[0]!.paths).toEqual(["docs/spring/rollout.md"]);
    // Another writer on another page from the same base never conflicts.
    const other = await content.writeDoc(env.ctx, claude, { path: "docs/spring/overview.md", text: fm("title: Overview", "# Overview\n\nWe plant the orchard first, in March.\n"), base_rev: base });
    expect(other.merged).toBe(false);
    // A same-page edit from the stale base merges when it touches other lines.
    const merged = await content.writeDoc(env.ctx, claude, { path: "docs/spring/rollout.md", text: fm("title: Rollout", "Line one.\n\nLine two, too.\n"), base_rev: base });
    expect(merged.merged).toBe(true);
    expect((await content.readDoc(env.ctx, ada, "docs/spring/rollout.md")).text).toBe(fm("title: Rollout", "Line one, edited.\n\nLine two, too.\n"));
    // ... and conflicts when it touches the same line.
    const clash = await content.writeDoc(env.ctx, claude, { path: "docs/spring/rollout.md", text: fm("title: Rollout", "Line one, clashing.\n\nLine two.\n"), base_rev: base }).catch((e) => e);
    expect((clash as Problem).code).toBe("stale_base");
    await content.patchDoc(env.ctx, claude, { path: "docs/spring/rollout.md", find: "Line two, too.", replace: "Line two, patched." });
    await content.appendDoc(env.ctx, claude, { path: "docs/spring/rollout.md", text: "Line three." });
    const page = await content.readDoc(env.ctx, ada, "docs/spring/rollout.md");
    expect(page.id).toBeNull();
    expect(page.text.startsWith("---\ntitle: Rollout\n---\n")).toBe(true);
    // Renaming a page writes its title into its file.
    await content.writeDoc(env.ctx, ada, { path: "docs/spring/rollout.md", text: page.text, base_rev: `r${page.rev}`, title: "Rollout plan" });
    expect((await content.readDocument(env.ctx, ada, "docs/spring")).pages[2]!.title).toBe("Rollout plan");
  });

  test("the library lists a document once, with its pages, last writer and snippets that name the page", async () => {
    const lib = await content.library(env.ctx, ada, {});
    const spring = lib.documents.find((d) => d.path === "docs/spring/index.md")!;
    expect(spring).toMatchObject({ title: "Spring launch plan", pages: 4, multi: true, author: "ada", hit: null });
    expect(lib.documents.some((d) => d.path.startsWith("docs/spring/") && d.path !== "docs/spring/index.md")).toBe(false);
    expect(lib.documents.find((d) => d.path === "docs/onboarding.md")).toMatchObject({ pages: 1, multi: false });
    expect(lib.total).toBe(lib.documents.length);
    expect(lib.groups).toEqual([]);
    const hits = await content.library(env.ctx, ada, { q: "moisture" });
    expect(hits.documents.map((d) => d.path)).toEqual(["docs/spring/index.md"]);
    const [start, end] = hits.marks;
    expect(hits.documents[0]!.hit).toEqual({ page: "Architecture", snippet: `Sensors report soil ${start}moisture${end}` });
    expect(hits.total).toBe(lib.total);
    // A single file's hit names no page.
    expect((await content.library(env.ctx, ada, { q: "welcome" })).documents[0]!.hit!.page).toBeNull();
    // The CLI's listing: pages say which document they belong to; a tag filter lists documents only.
    const listed = await content.listDocs(env.ctx, ada, { prefix: "docs/spring/" });
    expect(listed.find((d: any) => d.path === "docs/spring/overview.md")).toMatchObject({ document: "docs/spring/index.md" });
    expect((await content.listDocs(env.ctx, ada, { tag: "maturity:review\nmaturity:draft\nproject:spring-launch" })).map((d: any) => d.path)).toEqual(["docs/spring/index.md"]);
    expect((await content.listDocs(env.ctx, ada, { tag: "maturity:approved\nproject:spring-launch" })).length).toBe(0);
    expect((await content.listDocs(env.ctx, ada, { tag: "maturity:" })).map((d: any) => d.path)).toContain("docs/onboarding.md");
    expect((await content.listDocs(env.ctx, ada, { tag: "maturity:" })).map((d: any) => d.path)).not.toContain("docs/spring/index.md");
  });

  test("the folder's history names the files each revision touched", async () => {
    const rows = await content.documentLog(env.ctx, ada, "docs/spring/overview.md");
    expect(rows.at(-1)!.paths.sort()).toEqual(["docs/spring/architecture.md", "docs/spring/architecture/data-model.md", "docs/spring/index.md", "docs/spring/overview.md", "docs/spring/rollout.md"]);
    expect(rows[0]!.paths).toEqual(["docs/spring/rollout.md"]);
    expect(rows.every((r) => r.rev !== null)).toBe(true);
    // A single file's history is its own log.
    expect((await content.documentLog(env.ctx, ada, "docs/onboarding.md")).map((r) => r.paths)).toEqual([["docs/onboarding.md"]]);
  });

  test("a single file becomes a folder in one revision, keeping its ID; Details learns where its history is", async () => {
    const old = await content.readDoc(env.ctx, ada, "docs/onboarding.md");
    const r = await content.writeBatch(env.ctx, ada, { message: "Make Onboarding a multi-page document", files: {
      "docs/onboarding.md": { text: null, base: `r${old.rev}` },
      "docs/onboarding/index.md": { text: fm(`id: ${old.id}\ntitle: Onboarding\ntags:\n  - handbook\npages:\n  - file: onboarding.md\n  - file: first-week.md`), base: null },
      "docs/onboarding/onboarding.md": { text: fm("title: Onboarding", old.body), base: null },
      "docs/onboarding/first-week.md": { text: fm("title: First week"), base: null },
    } });
    const d = await content.readDocument(env.ctx, ada, "docs/onboarding/first-week.md");
    expect(d).toMatchObject({ path: "docs/onboarding/index.md", id: old.id, became: { rev: r.rev, from: "docs/onboarding.md" } });
    expect(d.pages.map((p) => p.title)).toEqual(["Onboarding", "First week"]);
    expect((await content.readDoc(env.ctx, ada, "docs/onboarding/onboarding.md")).id).toBeNull();
    const lib = await content.library(env.ctx, ada, {});
    expect(lib.documents.filter((x) => x.id === old.id).map((x) => x.path)).toEqual(["docs/onboarding/index.md"]);
  });

  test("a path rule naming the single file refuses the conversion", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/payroll.md", text: "# Payroll\n" });
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n  "workspace:docs/payroll.md": { grants: { read: [member:ada] } }\n` }, "rule");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const cur = await content.readDoc(env.ctx, ada, "docs/payroll.md");
    const e = await content.writeBatch(env.ctx, ada, { files: {
      "docs/payroll.md": { text: null, base: `r${cur.rev}` },
      "docs/payroll/index.md": { text: fm("title: Payroll\npages:\n  - file: payroll.md"), base: null },
      "docs/payroll/payroll.md": { text: fm("title: Payroll"), base: null },
    } }).catch((x) => x);
    expect((e as Problem).code).toBe("path_rule_names_file");
    expect((await content.readDoc(env.ctx, ada, "docs/payroll.md")).title).toBe("Payroll");
  });

  test("a hidden page is left out of the tree, the library, search and the history", async () => {
    await content.writeBatch(env.ctx, ada, { files: {
      "docs/team/index.md": { text: fm("title: Team handbook\npages:\n  - file: welcome.md\n  - file: pay.md"), base: null },
      "docs/team/welcome.md": { text: fm("title: Welcome", "Hello team.\n"), base: null },
      "docs/team/pay.md": { text: fm("title: Pay", "salary bands\n"), base: null },
    } });
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n  "workspace:docs/team/pay.md": { grants: { read: [member:ada] } }\n` }, "rule");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await content.writeDoc(env.ctx, ada, { path: "docs/team/welcome.md", text: fm("title: Welcome", "Hello, team.\n"), base_rev: "HEAD" });
    const doc = await content.readDocument(env.ctx, claude, "docs/team");
    expect(doc.pages.map((p) => p.title)).toEqual(["Welcome"]);
    // claude may edit the pages it reads, but not the page list: a page of it is hidden from claude.
    expect(doc.can).toEqual({ edit: true, restructure: false });
    expect((await content.readDocument(env.ctx, ada, "docs/team")).can).toEqual({ edit: true, restructure: true });
    expect((await content.readDocument(env.ctx, claude, "docs/team/pay.md").catch((e) => e) as Problem).code).toBe("not_found");
    expect((await content.library(env.ctx, claude, {})).documents.find((x) => x.path === "docs/team/index.md")!.pages).toBe(1);
    expect((await content.library(env.ctx, claude, { q: "salary" })).documents).toEqual([]);
    const rows = await content.documentLog(env.ctx, claude, "docs/team/welcome.md");
    expect(rows.map((r) => r.paths)).toEqual([["docs/team/welcome.md"]]);
    expect((await content.documentLog(env.ctx, ada, "docs/team")).length).toBe(2);
  });
});

// Fix round 1 (PR #257): the server guards the manifest and the page list; a page operation never drops or reveals what
// its writer cannot see; the workspace's updated, the library's last writer and tag+search follow the reader's view.
describe("manifest and page-list guards", () => {
  const code = (e: unknown) => (e as Problem).code;
  const head = async () => (await content.workspace(env.ctx)).head();
  const fails = async (p: Promise<unknown>) => p.then(() => null, (e) => e);

  test("an over-deep or duplicate-file pages: is refused with a 422 before any commit", async () => {
    await content.writeDoc(env.ctx, claude, { path: "docs/cyclic/one.md", text: "Existing page.\n" });
    const before = await head();
    const deep = fm(`title: Deep\npages:\n${Array.from({ length: 10 }, (_, i) => `${"    ".repeat(i)}  - file: p${i}.md\n${"    ".repeat(i)}    pages:`).join("\n")} []`);
    const twice = fm("title: Twice\npages:\n  - file: one.md\n  - file: two.md\n    pages:\n      - file: one.md");
    const outside = fm("title: Outside\npages:\n  - file: ../secret.md");
    const named = fm("title: Named\npages:\n  - file: index.md");
    for (const [text, says] of [[deep, "deeper"], [twice, "twice"], [outside, "inside the document's folder"], [named, "reserved"]] as const) {
      const e = await fails(content.writeDoc(env.ctx, claude, { path: "docs/cyclic/index.md", text }));
      expect(e).toBeInstanceOf(Problem);
      expect([(e as Problem).status, code(e)]).toEqual([422, "pages_invalid"]);
      expect((e as Problem).message).toContain(says);
      // The batch path too.
      expect(code(await fails(content.writeBatch(env.ctx, claude, { files: { "docs/cyclic/index.md": { text, base: null } } })))).toBe("pages_invalid");
    }
    expect(await head()).toBe(before);
    expect(await (await content.workspace(env.ctx)).read("docs/cyclic/index.md")).toBeNull();
  });

  test("front matter with a YAML alias cycle never reaches a reader: HTTP reads serve its text, writes store it, meta and rename refuse it", async () => {
    const repo = await content.workspace(env.ctx);
    const stored = {
      // (a) a stored manifest whose pages: contains itself, (b) an alias inside a pages entry, (c) a single file's key.
      "docs/stored/index.md": "---\ntitle: Stored\npages: &tree\n  - file: one.md\n    pages: *tree\n---\n",
      "docs/stored/one.md": fm("title: One", "Stored page.\n"),
      "docs/entry/index.md": "---\ntitle: Entry\npages: &p\n  - file: one.md\n    note: *p\n---\n",
      "docs/entry/one.md": fm("title: One", "Entry page.\n"),
      "docs/selfkey.md": "---\ntitle: Self\nself: &s\n  - *s\n---\nSelf body.\n",
    };
    // Straight into git, as an older server (or a hand edit) left it: no validation, no projection.
    await repo.write(stored, { handle: "ada", id: null }, "Stored alias cycles");
    const fresh = makeCtx(env.sql, env.ctx.dataDir, "http://test");
    await content.workspace(fresh);
    const app = buildApp(fresh);
    const token = await createSession(fresh, ada.memberId, "cli");
    const http = async (method: string, path: string, body?: unknown) => {
      const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
    };
    for (const path of ["docs/stored/index.md", "docs/entry/index.md", "docs/selfkey.md"] as const) {
      let rev = "";
      for (const route of ["/v1/docs/document", "/v1/docs/file"]) {
        const r = await http("GET", `${route}?path=${encodeURIComponent(path)}`);
        rev = r.json["rev"];
        expect([path, route, r.status]).toEqual([path, route, 200]);
        expect(r.json["text"]).toBe(stored[path]);
        expect(r.json["meta"]).toEqual({});
      }
      // I2/I4 (v2): a plain write stores such front matter byte for byte, so Raw can save a repair in progress; a reader
      // still never gets the cycle. docs.meta and a page rename, which edit the front matter, refuse it.
      const again = await http("PUT", "/v1/docs/file", { path, text: stored[path], base_rev: "HEAD" });
      expect([path, again.status, again.json["stored"]]).toEqual([path, 200, stored[path]]);
      const anew = await http("PUT", "/v1/docs/file", { path: `docs/new-${path.replaceAll("/", "-")}`, text: stored[path] });
      expect([path, anew.status, anew.json["stored"], anew.json["id"]]).toEqual([path, 200, stored[path], null]);
      const batch = await http("POST", "/v1/docs/batch", { files: { [path]: { text: stored[path], base: rev } } });
      expect([path, batch.status, batch.json["stored"]?.[path]]).toEqual([path, 200, stored[path]]);
      const read = await http("GET", `/v1/docs/document?path=${encodeURIComponent(path)}`);
      expect([read.json["text"], read.json["meta"]]).toEqual([stored[path], {}]);
      const meta = await http("POST", "/v1/docs/meta", { path, title: "Renamed" });
      expect([path, meta.status, meta.json["code"]]).toEqual([path, 422, "front_matter_invalid"]);
    }
    await content.writeBatch(fresh, ada, { files: { "docs/fmbad/index.md": { text: fm("title: Bad page\npages:\n  - file: one.md"), base: null }, "docs/fmbad/one.md": { text: stored["docs/selfkey.md"], base: null } } });
    const rename = await http("POST", "/v1/docs/pages", { path: "docs/fmbad", op: { kind: "rename", file: "one.md", title: "Uno" } });
    expect([rename.status, rename.json["code"]]).toEqual([422, "front_matter_invalid"]);
    expect(parseDoc("x.md", stored["docs/selfkey.md"]).problem).toContain("cycl");
    // Invalid YAML is the same case: stored as written, never rewritten without its front matter.
    const broken = "---\ntitle: [\n---\nBody.\n";
    expect((await http("PUT", "/v1/docs/file", { path: "docs/broken-yaml.md", text: broken })).json["stored"]).toBe(broken);
    expect((await http("POST", "/v1/docs/meta", { path: "docs/broken-yaml.md", add_tags: ["x"] })).json["code"]).toBe("front_matter_invalid");
    expect(pageEntries({ pages: [{ file: "a.md", pages: [{ file: "a.md" }] }] })).toEqual([{ file: "a.md" }]);
  });

  test("a partial reader's add, move and delete page keep the hidden page in the owner's tree; deleting the document is refused", async () => {
    // docs/team: welcome.md and pay.md, pay.md readable by ada only (the hidden-page test above).
    const d = await content.readDocument(env.ctx, claude, "docs/team");
    const visible = d.pages.map((p) => ({ file: p.file }));
    const owner = () => content.readDocument(env.ctx, ada, "docs/team").then((x) => x.pages.map((p) => p.file));
    expect(await owner()).toEqual(["welcome.md", "pay.md"]);
    const before = await head();
    // Add page, from claude's view, as the web sends it.
    const a = { tree: [...visible, { file: "three.md" }], file: "three.md" };
    const add = await fails(content.writeBatch(env.ctx, claude, { files: { [d.path]: { text: indexText(d.meta, { pages: a.tree }), base: `r${d.rev}` }, [`docs/team/${a.file}`]: { text: pageText("Three"), base: null } } }));
    expect([(add as Problem).status, code(add)]).toEqual([403, "hidden_pages"]);
    expect((add as Problem).message).not.toContain("pay");
    // Move (the page list written alone) and delete page.
    const move = await fails(content.writeDoc(env.ctx, claude, { path: d.path, text: indexText(d.meta, { pages: [{ file: "x.md" }, ...visible] }), base_rev: `r${d.rev}` }));
    expect(code(move)).toBe("hidden_pages");
    const del = { tree: visible.filter((x) => x.file !== "welcome.md") };
    expect(code(await fails(content.writeBatch(env.ctx, claude, { files: { [d.path]: { text: indexText(d.meta, { pages: del.tree }), base: `r${d.rev}` }, "docs/team/welcome.md": { text: null, base: `r${d.rev}` } } })))).toBe("hidden_pages");
    // Delete document: the batch the web sends, and docs.delete on index.md.
    expect(code(await fails(content.writeBatch(env.ctx, claude, { files: { [d.path]: { text: null, base: `r${d.rev}` }, "docs/team/welcome.md": { text: null, base: `r${d.rev}` } } })))).toBe("hidden_pages");
    expect(code(await fails(content.deleteDoc(env.ctx, claude, d.path)))).toBe("hidden_pages");
    expect(await head()).toBe(before);
    expect(await owner()).toEqual(["welcome.md", "pay.md"]);
    expect((await content.readDoc(env.ctx, ada, "docs/team/pay.md")).body).toBe("salary bands\n");
    // A page list that keeps the hidden page is claude's to write (the CLI, from index.md as read).
    await content.writeDoc(env.ctx, claude, { path: d.path, text: indexText(d.meta, { pages: [{ file: "pay.md" }, { file: "welcome.md" }] }), base_rev: `r${d.rev}` });
    expect(await owner()).toEqual(["pay.md", "welcome.md"]);
    // The verbs (I4) compute the page list from index.md at HEAD, unfiltered: claude's add and move keep the hidden page,
    // and so does deleting a page. Deleting the document, which would delete the hidden page, is still refused.
    await docVerbs.changePages(env.ctx, claude, { path: "docs/team", change: { op: "add", title: "Three" } });
    expect(await owner()).toEqual(["pay.md", "welcome.md", "three.md"]);
    await docVerbs.changePages(env.ctx, claude, { path: "docs/team", change: { op: "move", file: "three.md", before: "welcome.md" } });
    expect(await owner()).toEqual(["pay.md", "three.md", "welcome.md"]);
    const three = await content.readDocument(env.ctx, claude, "docs/team");
    await docVerbs.changePages(env.ctx, claude, { path: "docs/team", change: { op: "delete", file: "three.md" }, bases: { "three.md": three.rev } });
    expect(await owner()).toEqual(["pay.md", "welcome.md"]);
    const all = await content.readDocument(env.ctx, ada, "docs/team");
    const bases = Object.fromEntries(["index.md", "pay.md", "welcome.md"].map((f) => [f, all.rev]));
    expect(code(await fails(docVerbs.deleteDocument(env.ctx, claude, { id: all.id!, bases })))).toBe("hidden_pages");
    expect(await owner()).toEqual(["pay.md", "welcome.md"]);
  });

  test("updated is the reader's: an edit to a hidden page alone does not change it", async () => {
    const seen = (await content.readDocument(env.ctx, claude, "docs/team")).updated;
    await content.appendDoc(env.ctx, ada, { path: "docs/team/pay.md", text: "Only the hidden page changed." });
    expect((await content.readDocument(env.ctx, claude, "docs/team")).updated).toEqual(seen);
    expect((await content.readDocument(env.ctx, ada, "docs/team")).updated!.rev).toBeGreaterThan(seen!.rev!);
  });

  test("a folder is not a file: docs.document and docs.read on a folder with no index.md are 404", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/misc/a.md", text: "A.\n" });
    await content.writeDoc(env.ctx, ada, { path: "docs/misc/secret-plan.md", text: "S.\n" });
    expect(code(await fails(content.readDocument(env.ctx, claude, "docs/misc")))).toBe("not_found");
    expect(code(await fails(content.readDoc(env.ctx, claude, "docs/misc")))).toBe("not_found");
    expect(await (await content.workspace(env.ctx)).read("docs/misc")).toBeNull();
  });

  test("only a document under docs/ becomes a folder", async () => {
    await content.writeDoc(env.ctx, ada, { path: "projects/spring/lead.md", text: "# Lead notes\n\nKeep going.\n" });
    const old = await content.readDoc(env.ctx, ada, "projects/spring/lead.md");
    expect((await content.readDocument(env.ctx, ada, "projects/spring/lead.md")).can.restructure).toBe(false);
    const e = await fails(convert(old.path, old.rev!));
    expect([(e as Problem).status, code(e)]).toEqual([422, "convert_outside_docs"]);
    expect((await content.readDoc(env.ctx, ada, "projects/spring/lead.md")).text).toBe(old.text);
  });

  test("index.md is the manifest's: a page named Index is index-2.md, docs/index.md converts keeping its ID and tags", async () => {
    expect(freeFile(new Set(), "index")).toBe("index-2.md");
    expect(freeFile(new Set(["a.md"]), pageStem("Index", null))).toBe("index-2.md");
    expect(freeFile(new Set(["a.md"]), pageStem("Index", "a.md"))).toBe("a/index-2.md");
    await content.writeDoc(env.ctx, ada, { path: "docs/index.md", text: "# Original\n\nOriginal body.\n", tags: ["oldtag"] });
    const old = await content.readDoc(env.ctx, ada, "docs/index.md");
    const c = await convert(old.path, old.rev!);
    expect(Object.keys(c.stored).sort()).toEqual(["docs/index.md", "docs/index/index-2.md", "docs/index/index.md", "docs/index/second.md"]);
    const d = await content.readDocument(env.ctx, ada, "docs/index/second.md");
    expect(d).toMatchObject({ path: "docs/index/index.md", folder: "docs/index", id: old.id, tags: ["oldtag"] });
    expect(d.pages.map((p) => [p.file, p.title])).toEqual([["index-2.md", "Original"], ["second.md", "Second"]]);
    expect(d.pages[0]!.text).toContain("Original body.");
    // Two writes to one path are refused, not collapsed.
    const e = await fails(content.writeBatch(env.ctx, ada, { files: { "docs/dup.md": { text: "a", base: null }, "/docs/dup.md": { text: "b", base: null } } }));
    expect(code(e)).toBe("duplicate_path");
  });

  test("a conversion after a save reads the revision the server stored: empty, scalar and title-less front matter, a non-string ID", async () => {
    const cases: [string, string, string, string][] = [
      ["empty", "---\n\n---\nBody.\n", "stored-empty", "Body.\n"],
      ["scalar", "---\njust words\n---\n# Handbook\n\nBody.\n", "Handbook", "# Handbook\n\nBody.\n"],
      ["untitled", "---\ntags:\n  - a\n---\nBody.\n", "stored-untitled", "Body.\n"],
      ["numbered", "---\nid: 123\ntitle: Numbered\n---\nBody.\n", "Numbered", "Body.\n"],
    ];
    for (const [name, saved, title, body] of cases) {
      const path = `docs/stored-${name}.md`;
      await content.writeDoc(env.ctx, ada, { path, text: "---\ntitle: Before\nowner: ada\n---\n# Before\n\nOld.\n" });
      const before = await content.readDoc(env.ctx, ada, path);
      // The save (as Raw sends it), then what doAddPage converts: that revision as the server stored it.
      const w = await content.writeDoc(env.ctx, ada, { path, text: saved, base_rev: `r${before.rev}` });
      const fresh = await content.readDoc(env.ctx, ada, path, `r${w.rev}`);
      await convert(fresh.path, fresh.rev!);
      const d = await content.readDocument(env.ctx, ada, `docs/stored-${name}`);
      expect([d.id, d.title, d.meta["owner"]]).toEqual([before.id, title, undefined]);
      expect(d.text).toBe(renderDoc({ ...fresh.meta, title, pages: [{ file: `stored-${name}.md` }, { file: "second.md" }] }, ""));
      expect(d.pages.map((p) => [p.title, p.text])).toEqual([[title, pageText(title, body)], ["Second", pageText("Second")]]);
    }
  });

  test("a tag filter with a search matches a document by its pages' text, never a hidden page's", async () => {
    await content.writeBatch(env.ctx, ada, { files: {
      "docs/tagged/index.md": { text: indexText({ title: "Tagged", tags: ["private-tag"] }, { pages: [{ file: "one.md" }, { file: "secret.md" }] }), base: null },
      "docs/tagged/one.md": { text: pageText("One", "One body.\n"), base: null },
      "docs/tagged/secret.md": { text: pageText("Secret", "Hush words.\n"), base: null },
    } });
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n  "workspace:docs/team/pay.md": { grants: { read: [member:ada] } }\n  "workspace:docs/tagged/secret.md": { grants: { read: [member:ada] } }\n` }, "rule");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const paths = (actor: Actor, q: string) => content.listDocs(env.ctx, actor, { tag: "private-tag", q }).then((r) => r.map((x: any) => x.path));
    expect(await paths(claude, "One body")).toEqual(["docs/tagged/index.md"]);
    expect(await paths(claude, "Hush")).toEqual([]);
    expect(await paths(ada, "Hush")).toEqual(["docs/tagged/index.md"]);
    expect(await paths(claude, "nowhere")).toEqual([]);
  });

  test("the library's last writer follows commit order, not the second-precision commit time", async () => {
    const prior = process.env["GIT_AUTHOR_DATE"];
    try {
      process.env["GIT_AUTHOR_DATE"] = "2026-01-01T00:00:00Z";
      await content.writeBatch(env.ctx, ada, { files: {
        "docs/clock/index.md": { text: indexText({ title: "Clock" }, { pages: [{ file: "one.md" }, { file: "two.md" }] }), base: null },
        "docs/clock/one.md": { text: pageText("One"), base: null },
        "docs/clock/two.md": { text: pageText("Two"), base: null },
      } });
      process.env["GIT_AUTHOR_DATE"] = "2026-01-01T00:00:01Z";
      await content.appendDoc(env.ctx, ada, { path: "docs/clock/one.md", text: "ada first" });
      await content.appendDoc(env.ctx, claude, { path: "docs/clock/two.md", text: "claude last" });
      expect((await content.library(env.ctx, ada, {})).documents.find((x) => x.path === "docs/clock/index.md")!.author).toBe("claude");
      await content.appendDoc(env.ctx, ada, { path: "docs/clock/one.md", text: "ada last" });
      expect((await content.library(env.ctx, ada, {})).documents.find((x) => x.path === "docs/clock/index.md")!.author).toBe("ada");
      expect((await content.readDocument(env.ctx, ada, "docs/clock")).updated!.author).toBe("ada");
    } finally {
      if (prior === undefined) delete process.env["GIT_AUTHOR_DATE"]; else process.env["GIT_AUTHOR_DATE"] = prior;
    }
  });
});

test("mue doc-log --document is a switch: at the end, and before --json", async () => {
  const app = buildApp(env.ctx);
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const mue = async (args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: await createSession(env.ctx, ada.memberId, "cli") },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  };
  try {
    const end = await mue(["doc-log", "docs/spring/overview.md", "--document"]);
    expect([end.exit, end.err]).toEqual([0, ""]);
    expect(end.out).toContain("(docs/spring/rollout.md)");
    const json = await mue(["doc-log", "docs/spring/overview.md", "--document", "--json"]);
    expect(json.exit).toBe(0);
    const rows = JSON.parse(json.out) as { paths: string[] }[];
    expect(rows.some((r) => r.paths.includes("docs/spring/rollout.md"))).toBe(true);
    expect(rows.length).toBeGreaterThan(1);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("declared tag groups", () => {
  test("taxonomy/tags.yaml declares groups and their values; the library returns them", async () => {
    const yaml = `docs:\n  tags:\n    - group: maturity\n      values: [draft, review, approved]\n    - group: project\n      label: Projects\n`;
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": yaml }, "groups");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    expect((await content.library(env.ctx, ada, {})).groups).toEqual([{ group: "maturity", values: ["draft", "review", "approved"] }, { group: "project", label: "Projects" }]);
    for (const [bad, message] of [
      ["    - group: Maturity\n", "lower-case"],
      ["    - group: a\n    - group: a\n", "declared twice"],
      ["    - group: a\n      values: [x, x]\n", "lists a value twice"],
    ]) {
      const e = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `docs:\n  tags:\n${bad}` }, "bad").then((x) => mergeDraft(env.ctx, ada, x.id, x.version, x.diff_hash)).catch((x) => x);
      expect(JSON.stringify(e)).toContain(message!);
    }
  });
});
