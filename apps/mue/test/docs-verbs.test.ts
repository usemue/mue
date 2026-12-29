// Docs v2, server (plan r4, step 2): writes are stored byte for byte and answered with what was stored (I2); every
// lane write has a receipt (I3); the compound operations are server verbs over HEAD with expected bases (I4); a
// document is its doc_ ID, unique, resolved consistently, and a web save is bound to the file it was made for (I6).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import type { Actor } from "../src/domain/access.ts";
import { renderDoc } from "../src/domain/doc-pages.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import * as content from "../src/server/content.ts";
import { makeCtx } from "../src/server/context.ts";
import * as verbs from "../src/server/doc-verbs.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let claude: Actor;
let http: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, any> }>;
beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, ada.memberId, "cli");
  http = async (method, path, body) => {
    const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
  };
});
afterAll(() => env.close());

const fm = (meta: string, body = "") => `---\n${meta}\n---\n${body}`;
const code = (e: unknown) => (e as Problem).code;
const extra = (e: unknown) => (e as Problem).extra as Record<string, any>;
const fails = async (p: Promise<unknown>) => p.then(() => null, (e) => e);
const repo = () => content.workspace(env.ctx);
const head = async () => (await repo()).head();
/** Straight into git, as an older server, a hand edit or a sync from before v2 left it: no hooks, no projection. */
const raw = async (files: Record<string, string | null>) => (await repo()).write(files, { handle: "ada", id: null }, "Raw write");
/** A new server on the same data: the startup reindex rebuilds doc_index from HEAD. */
const restart = async () => {
  const ctx = makeCtx(env.sql, env.ctx.dataDir, "http://test");
  await content.workspace(ctx);
  return ctx;
};

describe("I2: what a write stores, and the answer that says so", () => {
  test("T-verbatim: a file with its ID, a folder page, a CRLF file and unparseable front matter are stored byte for byte", async () => {
    const odd = "---\nid: doc_verbatim1\ntitle:   Spaced   # a comment\ntags: [a, b]\ncustom: {x: 1}\n---\n\nBody.\n";
    await content.writeDoc(env.ctx, ada, { path: "docs/verbatim.md", text: "# First\n" });
    const first = await content.readDoc(env.ctx, ada, "docs/verbatim.md");
    const withItsId = odd.replace("doc_verbatim1", first.id!);
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/verbatim.md", text: withItsId, base_rev: `r${first.rev}` });
    expect([w.stored, (await content.readDoc(env.ctx, ada, "docs/verbatim.md")).text]).toEqual([withItsId, withItsId]);
    // A page of a multi-page document has no ID and keeps any keys it has.
    await content.writeBatch(env.ctx, ada, { files: { "docs/vf/index.md": { text: fm("id: doc_vf\ntitle: VF\npages:\n  - file: one.md"), base: null }, "docs/vf/one.md": { text: fm("title: One"), base: null } } });
    const page = "---\ntitle:  One  \nnote: kept\n---\nText.\n";
    expect((await content.writeDoc(env.ctx, ada, { path: "docs/vf/one.md", text: page, base_rev: "HEAD" })).stored).toBe(page);
    // CRLF stays CRLF, ID and all.
    const crlf = `---\r\nid: ${first.id}\r\ntitle: CRLF\r\n---\r\nLine one.\r\nLine two.\r\n`;
    expect((await content.writeDoc(env.ctx, ada, { path: "docs/verbatim.md", text: crlf, base_rev: "HEAD" })).stored).toBe(crlf);
    const bad = "---\ntitle: [\n---\nRepair in progress.\n";
    expect((await content.writeDoc(env.ctx, ada, { path: "docs/verbatim.md", text: bad, base_rev: "HEAD" })).stored).toBe(bad);
  });

  test("T-stored-returned: plain, merged, ID inserted, the CLI's title, a batch, and sync push with a deletion", async () => {
    const made = await content.writeDoc(env.ctx, ada, { path: "docs/stored.md", text: "Alpha.\n\nBeta.\n\nGamma.\n" });
    // ID inserted: the first key, every other byte as sent.
    expect(made.stored).toBe(`---\nid: ${made.id}\n---\nAlpha.\n\nBeta.\n\nGamma.\n`);
    expect(made.parsed).toEqual({ title: "stored", tags: [] });
    const base = `r${made.rev}`;
    const plain = `---\nid: ${made.id}\ntitle: Stored\n---\nAlpha!\n\nBeta.\n\nGamma.\n`;
    const p = await content.writeDoc(env.ctx, ada, { path: "docs/stored.md", text: plain, base_rev: base });
    expect([p.stored, p.merged, p.parsed.title]).toEqual([plain, false, "Stored"]);
    // Merged: another region's change from the same base, and who wrote the newer revision.
    const m = await content.writeDoc(env.ctx, claude, { path: "docs/stored.md", text: `---\nid: ${made.id}\n---\nAlpha.\n\nBeta.\n\nGamma, edited.\n`, base_rev: base });
    expect([m.stored, m.merged, m.theirs]).toEqual([`---\nid: ${made.id}\ntitle: Stored\n---\nAlpha!\n\nBeta.\n\nGamma, edited.\n`, true, { rev: p.rev, author: "ada" }]);
    expect((await content.readDoc(env.ctx, ada, "docs/stored.md")).text).toBe(m.stored);
    // The CLI's --title re-renders the front matter, and says so in stored.
    const t = await content.writeDoc(env.ctx, ada, { path: "docs/stored.md", text: "Body.\n", base_rev: "HEAD", title: "Titled", tags: ["x"] });
    expect(t.stored).toBe(`---\nid: ${made.id}\ntitle: Titled\ntags:\n  - x\n---\nBody.\n`);
    // A batch answers stored per file, and a sync push's deletion is null in files (mue sync push reads it).
    const b = await http("POST", "/v1/docs/batch", { files: { "docs/stored.md": { text: null, base: `r${t.rev}` }, "docs/stored-two.md": { text: "Two.\n", base: null } } });
    expect(b.status).toBe(200);
    expect(b.json["files"]["docs/stored.md"]).toBeNull();
    expect(b.json["stored"]["docs/stored-two.md"]).toMatch(/^---\nid: doc_\w+\n---\nTwo\.\n$/);
    expect(b.json["files"]).toEqual(b.json["stored"]);
  });

  test("T-cli-mints-id: a CLI write with no ID still gets one, the rest untouched", async () => {
    const r = await http("PUT", "/v1/docs/file", { path: "docs/cli-mint.md", text: "---\ntitle: From the CLI\nowner: ada\n---\nHi.\n" });
    expect(r.status).toBe(200);
    expect(r.json["stored"]).toBe(`---\nid: ${r.json["id"]}\ntitle: From the CLI\nowner: ada\n---\nHi.\n`);
    expect(r.json["id"]).toMatch(/^doc_/);
  });

  test("a stale_base names the revision and author of the file's last commit, from every caller", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/stale.md", text: "One line.\n" });
    const b = await content.writeDoc(env.ctx, claude, { path: "docs/stale.md", text: `---\nid: ${a.id}\n---\nTheir line.\n`, base_rev: `r${a.rev}` });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/stale.md", text: `---\nid: ${a.id}\n---\nMy line.\n`, base_rev: `r${a.rev}` }));
    expect([code(e), extra(e)["rev"], extra(e)["author"], extra(e)["current"]]).toEqual(["stale_base", b.rev, "claude", b.stored]);
    const batch = await fails(content.writeBatch(env.ctx, ada, { files: { "docs/stale.md": { text: `---\nid: ${a.id}\n---\nMy line.\n`, base: `r${a.rev}` } } }));
    expect([code(batch), extra(batch)["rev"], extra(batch)["author"]]).toEqual(["stale_base", b.rev, "claude"]);
  });
});

describe("I6: one document, one ID", () => {
  test("T-dup-id: a write, the CLI and a batch that introduce a duplicate are refused; a duplicate from before v2 stays writable", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/dup-a.md", text: "A.\n" });
    const taken = fm(`id: ${a.id}\ntitle: Copy`, "Copied.\n");
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/dup-b.md", text: taken })))).toBe("doc_id_taken");
    expect((await http("PUT", "/v1/docs/file", { path: "docs/dup-c.md", text: taken })).json["code"]).toBe("doc_id_taken");
    // Two new files in one batch with one ID.
    const both = await fails(content.writeBatch(env.ctx, ada, { files: { "docs/dup-d.md": { text: fm("id: doc_dupnew"), base: null }, "docs/dup-e.md": { text: fm("id: doc_dupnew"), base: null } } }));
    expect(code(both)).toBe("doc_id_taken");
    // Changing a file's ID to a taken one is introducing it too.
    const other = await content.writeDoc(env.ctx, ada, { path: "docs/dup-f.md", text: "F.\n" });
    // (A file keeps the ID it was created with: changing it is refused before the duplicate check.)
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/dup-f.md", text: fm(`id: ${a.id}`), base_rev: `r${other.rev}` })))).toBe("doc_id");
    // An existing duplicate (straight into git, then a restart reindexes it) keeps saving with its ID unchanged.
    await raw({ "docs/old-dup-1.md": fm("id: doc_olddup", "One.\n"), "docs/old-dup-2.md": fm("id: doc_olddup", "Two.\n") });
    await restart();
    const keep = await content.writeDoc(env.ctx, ada, { path: "docs/old-dup-1.md", text: fm("id: doc_olddup", "One, edited.\n"), base_rev: "HEAD" });
    expect(keep.stored).toBe(fm("id: doc_olddup", "One, edited.\n"));
    // A conversion's move holds the ID once, in one commit.
    const conv = await content.writeDoc(env.ctx, ada, { path: "docs/conv-id.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: conv.id!, change: { op: "add", title: "Second" }, bases: { "conv-id.md": conv.rev } });
    expect((c as { document: { id: string } }).document.id).toBe(conv.id!);
  });

  test("T-ambiguous: two files outside docs/ holding one ID answer doc_id_ambiguous by ID; each still opens by path", async () => {
    // Under docs/ the startup backfill gives each copy its own ID (identifyDocuments); elsewhere nothing is rewritten.
    await raw({ "notes/amb-1.md": fm("id: doc_ambig", "One.\n"), "notes/amb-2.md": fm("id: doc_ambig", "Two.\n") });
    const ctx = await restart();
    const e = await fails(verbs.readDocumentById(ctx, ada, "doc_ambig"));
    expect([(e as Problem).status, code(e), extra(e)["paths"]]).toEqual([409, "doc_id_ambiguous", ["notes/amb-1.md", "notes/amb-2.md"]]);
    expect((await content.readDocument(ctx, ada, "notes/amb-2.md")).text).toContain("Two.");
  });

  test("T-by-id-consistent: a by-ID read queued behind a write reads what that write committed; a deleted ID is 404 deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/byid.md", text: "Before.\n" });
    const r = await repo();
    let release!: () => void;
    const gate = r.exclusive(() => new Promise<void>((res) => (release = res)));
    const write = content.writeDoc(env.ctx, ada, { path: "docs/byid.md", text: fm(`id: ${d.id}`, "After.\n"), base_rev: `r${d.rev}` });
    await Bun.sleep(100);
    const read = verbs.readDocumentById(env.ctx, ada, d.id!);
    release();
    await gate;
    expect((await read).text).toBe((await write).stored);
    await content.deleteDoc(env.ctx, ada, "docs/byid.md");
    const gone = await fails(verbs.readDocumentById(env.ctx, ada, d.id!, "docs/byid.md"));
    expect([(gone as Problem).status, code(gone), extra(gone)["deleted"]?.["author"]]).toEqual([404, "deleted", "ada"]);
  });

  test("T-reindex-wait: a by-ID read on a restarted server waits for the startup reindex, never answering deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/reindex.md", text: "Kept.\n" });
    // The projection lost (as after a crash before it caught up): the reindex on startup rebuilds it first.
    await env.sql`delete from doc_index where path = 'docs/reindex.md'`;
    const ctx = makeCtx(env.sql, env.ctx.dataDir, "http://test");
    expect((await verbs.readDocumentById(ctx, ada, d.id!)).path).toBe("docs/reindex.md");
  });

  test("T-target-moved: a save bound to a converted file is refused with where it is now", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/moving.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Next" }, bases: { "moving.md": d.rev } });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/moving.md", text: "Body, edited.\n", base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "moving.md" } }));
    expect([code(e), extra(e)["moved_to"]]).toMatchObject(["target_moved", { path: "docs/moving/moving.md", file: "moving.md", id: d.id }]);
  });

  test("T-moved-to: reading a converted path by path is 404 with moved_to (old links, the CLI)", async () => {
    for (const read of [() => content.readDoc(env.ctx, ada, "docs/moving.md"), () => content.readDocument(env.ctx, ada, "docs/moving.md")]) {
      const e = await fails(read());
      expect([(e as Problem).status, extra(e)["moved_to"]?.["path"], extra(e)["moved_to"]?.["index"]]).toEqual([404, "docs/moving/moving.md", "docs/moving/index.md"]);
    }
    expect(extra(await fails(content.readDoc(env.ctx, ada, "docs/never-was.md")))["moved_to"]).toBeUndefined();
  });

  test("T-page-deleted: a save bound to a page or a document another writer deleted is refused, never written", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/deleting.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "deleting.md": d.rev } });
    const doc = (c as { document: { rev: number; id: string } }).document;
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": doc.rev } });
    const before = await head();
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/deleting/two.md", text: "Mine.\n", base_rev: `r${doc.rev}`, bind: { doc_id: d.id!, file: "two.md" } }));
    expect([code(e), extra(e)["deleted"]?.["author"]]).toEqual(["page_deleted", "claude"]);
    // The whole document deleted.
    const all = await content.readDocument(env.ctx, ada, "docs/deleting");
    await verbs.deleteDocument(env.ctx, claude, { id: d.id!, bases: { "index.md": all.rev, "deleting.md": all.rev } });
    const g = await fails(content.writeDoc(env.ctx, ada, { path: "docs/deleting/deleting.md", text: "Mine.\n", base_rev: `r${doc.rev}`, bind: { doc_id: d.id!, file: "deleting.md" } }));
    expect([code(g), extra(g)["document_deleted"]]).toEqual(["page_deleted", true]);
    expect((await (await repo()).log(null, 3)).map((x) => x.message)).not.toContain("Edit docs/deleting/two.md");
    expect(await (await repo()).read("docs/deleting/two.md")).toBeNull();
    expect(before).not.toBe(await head());
  });

  test("identifyDocuments: at startup every docs/ file gets its own ID, in one commit; pages, broken YAML and files outside docs/ are left alone", async () => {
    await raw({
      "docs/bf-none.md": "No front matter.\n", "docs/bf-front.md": "---\ntitle: Has a title\n---\nBody.\n",
      "docs/bf-dup-a.md": fm("id: doc_bfdup", "A.\n"), "docs/bf-dup-b.md": fm("id: doc_bfdup", "B.\n"),
      "docs/bf-broken.md": "---\ntitle: [\n---\nB.\n", "notes/bf-out.md": "Outside.\n",
    });
    const before = (await (await repo()).log(null, 1))[0]!.rev;
    await restart();
    const r = await repo();
    const [last] = await r.log(null, 1);
    expect([last!.message, last!.author, last!.rev]).toEqual(["Give every document under docs/ its own ID", "mue", (before ?? 0) + 1]);
    expect(await r.read("docs/bf-none.md")).toMatch(/^---\nid: doc_\w+\n---\nNo front matter\.\n$/);
    expect(await r.read("docs/bf-front.md")).toMatch(/^---\nid: doc_\w+\ntitle: Has a title\n---\nBody\.\n$/);
    expect(await r.read("docs/bf-dup-a.md")).toBe(fm("id: doc_bfdup", "A.\n"));
    expect(await r.read("docs/bf-dup-b.md")).not.toContain("doc_bfdup");
    expect([await r.read("docs/bf-broken.md"), await r.read("notes/bf-out.md")]).toEqual(["---\ntitle: [\n---\nB.\n", "Outside.\n"]);
    // Idempotent: a second start commits nothing.
    await restart();
    expect((await r.log(null, 1))[0]!.rev).toBe(last!.rev);
  });

  test("gate 2 #10: a page deleted and added again under its name is another page: a save bound to the old one is page_deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/cont.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "cont.md": d.rev } }) as Record<string, any>;
    const rev = c["document"]["rev"];
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": rev } });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" } });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/cont/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: `r${rev}`, bind: { doc_id: d.id!, file: "two.md" } }));
    expect(code(e)).toBe("page_deleted");
  });
});

describe("I3: receipts", () => {
  test("T-write-receipt: a lost answer after a merge, after an ID insertion and for a create is read back, and a resend never applies twice", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/receipt.md", text: "One.\n\nTwo.\n" });
    await content.writeDoc(env.ctx, claude, { path: "docs/receipt.md", text: `---\nid: ${a.id}\n---\nOne, theirs.\n\nTwo.\n`, base_rev: `r${a.rev}` });
    const sent = { path: "docs/receipt.md", text: `---\nid: ${a.id}\n---\nOne.\n\nTwo, mine.\n`, base_rev: `r${a.rev}`, write_id: "w-merge-1" };
    const w = await http("PUT", "/v1/docs/file", sent);
    expect(w.json["merged"]).toBe(true);
    const got = await http("GET", "/v1/docs/receipt?write_id=w-merge-1");
    expect([got.status, got.json["stored"], got.json["rev"], got.json["replayed"]]).toEqual([200, w.json["stored"], w.json["rev"], true]);
    const h = await head();
    const again = await http("PUT", "/v1/docs/file", sent);
    expect([again.json["rev"], again.json["replayed"], await head()]).toEqual([w.json["rev"], true, h]);
    // An ID the server inserted is in the receipt.
    await http("PUT", "/v1/docs/file", { path: "docs/receipt-new.md", text: "New.\n", write_id: "w-legacy-1" });
    expect((await http("GET", "/v1/docs/receipt?write_id=w-legacy-1")).json["id"]).toMatch(/^doc_/);
    // Never committed: 404 not_committed (send it again, same ID). Another member's receipt is not yours.
    expect((await http("GET", "/v1/docs/receipt?write_id=w-never")).json["code"]).toBe("not_committed");
    await content.writeDoc(env.ctx, claude, { path: "docs/receipt-claude.md", text: "C.\n", write_id: "w-claude-1" });
    expect((await http("GET", "/v1/docs/receipt?write_id=w-claude-1")).json["code"]).toBe("not_committed");
  });

  test("T-create-key: a create key the server committed answers that document, never a second one", async () => {
    const one = await http("POST", "/v1/docs/create", { create_key: "new:1:nonce-a", title: "Field notes", body: "First words.\n" });
    expect([one.status, one.json["path"], one.json["stored"]]).toEqual([200, "docs/field-notes.md", `---\nid: ${one.json["id"]}\ntitle: Field notes\n---\nFirst words.\n`]);
    expect(one.json["document"]["id"]).toBe(one.json["id"]);
    const two = await http("POST", "/v1/docs/create", { create_key: "new:1:nonce-a", title: "Field notes", body: "Newer words.\n" });
    expect([two.json["path"], two.json["id"], two.json["replayed"], two.json["stored"]]).toEqual([one.json["path"], one.json["id"], true, one.json["stored"]]);
    expect((await content.listDocs(env.ctx, ada, { prefix: "docs/field-notes" })).length).toBe(1);
    // Another key with the same title gets a fresh slug.
    expect((await http("POST", "/v1/docs/create", { create_key: "new:2:nonce-b", title: "Field notes" })).json["path"]).toBe("docs/field-notes-2.md");
    expect((await http("GET", "/v1/docs/receipt?write_id=new:1:nonce-a")).json["path"]).toBe("docs/field-notes.md");
  });
});

describe("I4: the verbs", () => {
  test("docs.meta sets the title and tags of index.md or a single file, every other byte kept", async () => {
    // A comment in the front matter: refused (option B, rule 6), the file untouched.
    await raw({ "docs/meta-annotated.md": "---\n# keep this comment\nid: doc_metaann\ntitle: Old\n---\nBody.\n" });
    const text = "---\nid: doc_metakeep\ntitle: Old\ntags:\n  - a\nowner: ada\n---\n\nBody stays.\n";
    await raw({ "docs/meta.md": text });
    await restart();
    const ann = await http("POST", "/v1/docs/meta", { id: "doc_metaann", title: "New" });
    expect([ann.status, ann.json["code"]]).toEqual([409, "front_matter_annotated"]);
    const m = await http("POST", "/v1/docs/meta", { id: "doc_metakeep", title: "New", add_tags: ["b", "a"], remove_tags: ["zz"], write_id: "w-meta-1" });
    expect(m.status).toBe(200);
    expect(m.json["stored"]).toBe("---\nid: doc_metakeep\ntitle: New\ntags:\n  - a\n  - b\nowner: ada\n---\n\nBody stays.\n");
    expect(m.json["parsed"]).toEqual({ title: "New", tags: ["a", "b"] });
    const r = await http("POST", "/v1/docs/meta", { id: m.json["id"], remove_tags: ["a"] });
    expect(r.json["parsed"]["tags"]).toEqual(["b"]);
    expect((await http("GET", "/v1/docs/receipt?write_id=w-meta-1")).json["rev"]).toBe(m.json["rev"]);
  });

  test("conversion: index.md keeps the ID and front matter, the old body is the first page, then the new page", async () => {
    const saved = "---\ntitle: Field guide\ntags:\n  - handbook\n  - onboarding\nowner: robin\nnote: kept\n---\n# Guide\n\nWelcome, edited.\n";
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/guide.md", text: saved });
    const c = await verbs.changePages(env.ctx, ada, { id: w.id!, change: { op: "add", title: "First week" }, bases: { "guide.md": w.rev } }) as Record<string, any>;
    expect(c["converted"]).toEqual({ from: "docs/guide.md", to: "docs/guide/guide.md", file: "guide.md", index: "docs/guide/index.md" });
    expect(c["stored"]).toEqual({
      "docs/guide.md": null,
      "docs/guide/index.md": `---\nid: ${w.id}\ntitle: Field guide\ntags:\n  - handbook\n  - onboarding\nowner: robin\nnote: kept\npages:\n  - file: guide.md\n  - file: first-week.md\n---\n`,
      "docs/guide/guide.md": "---\ntitle: Field guide\n---\n# Guide\n\nWelcome, edited.\n",
      "docs/guide/first-week.md": "---\ntitle: First week\n---\n",
    });
    expect([c["file"], c["path"], c["document"]["path"]]).toEqual(["first-week.md", "docs/guide/first-week.md", "docs/guide/index.md"]);
    // Front matter that is empty, a scalar or absent: the title is parseDoc's (the heading, else the file name).
    for (const [name, text, title] of [["conv-empty", "---\n\n---\nBody.\n", "conv-empty"], ["conv-scalar", "---\njust words\n---\n# Handbook\n\nBody.\n", "Handbook"], ["conv-none", "Body only.\n", "conv-none"]] as const) {
      const x = await content.writeDoc(env.ctx, ada, { path: `docs/${name}.md`, text });
      const y = await verbs.changePages(env.ctx, ada, { id: x.id!, change: { op: "add", title: "Two" }, bases: { [`${name}.md`]: x.rev } }) as Record<string, any>;
      expect([y["document"]["id"], y["document"]["title"], y["document"]["pages"][0]["title"]]).toEqual([x.id, title, title]);
    }
  });

  test("T-pages-add-body: an added page keeps only the body region of the text it is given", async () => {
    const d = await content.readDocument(env.ctx, ada, "docs/guide");
    const r = await http("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Saved copy", body: "---\nid: doc_notforapage\ntitle: Elsewhere\n---\nKept words.\n", after: "guide.md" } });
    expect(r.json["stored"]["docs/guide/saved-copy.md"]).toBe("---\ntitle: Saved copy\n---\nKept words.\n");
    expect(r.json["document"]["pages"].map((p: { file: string }) => p.file)).toEqual(["guide.md", "saved-copy.md", "first-week.md"]);
    // A subpage sits in its parent's folder; a move and a rename are intents on file names.
    const sub = await http("POST", "/v1/docs/pages", { id: d.id, op: { kind: "add", title: "Day one", parent: "first-week.md" } });
    expect(sub.json["file"]).toBe("first-week/day-one.md");
    const mv = await http("POST", "/v1/docs/pages", { id: d.id, op: { kind: "move", file: "first-week.md", before: "guide.md" } });
    expect(mv.json["document"]["pages"].map((p: { file: string }) => p.file)).toEqual(["first-week.md", "guide.md", "saved-copy.md"]);
    const rn = await http("POST", "/v1/docs/pages", { id: d.id, op: { kind: "rename", file: "saved-copy.md", title: "Kept copy" }, write_id: "w-rename-1" });
    expect([rn.json["stored"], rn.json["parsed"]["title"]]).toEqual(["---\ntitle: Kept copy\n---\nKept words.\n", "Kept copy"]);
    const gone = await http("POST", "/v1/docs/pages", { id: d.id, op: { kind: "move", file: "guide.md", after: "nope.md" } });
    expect([gone.status, gone.json["code"], gone.json["document"]["id"]]).toEqual([409, "anchor_gone", d.id]);
  });

  test("T-verb-bases: delete page, conversion, Restore and Delete document refuse a stale base; unrelated commits never block", async () => {
    const d = await content.readDocument(env.ctx, ada, "docs/guide");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "guide.md" } })))).toBe("base_required");
    // Another page changes: the delete still applies at its base.
    await content.writeDoc(env.ctx, claude, { path: "docs/guide/saved-copy.md", text: "---\ntitle: Kept copy\n---\nTheirs.\n", base_rev: "HEAD" });
    // The page itself changes: stale, with its text, revision and author; and the refusal carries the document.
    const w = await content.writeDoc(env.ctx, claude, { path: "docs/guide/first-week/day-one.md", text: "---\ntitle: Day one\n---\nChanged.\n", base_rev: "HEAD" });
    // Every file it deletes needs its base: a subpage the client never saw (no base) refuses (gate #5), a changed one is stale.
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "first-week.md" }, bases: { "first-week.md": d.rev } })))).toBe("base_required");
    const sub = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "first-week.md" }, bases: { "first-week.md": d.rev, "first-week/day-one.md": d.rev } }));
    expect(code(sub)).toBe("stale_base");
    const del = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "first-week/day-one.md" }, bases: { "first-week/day-one.md": d.rev } }).catch((e) => e);
    expect([code(del), extra(del)["rev"], extra(del)["author"], extra(del)["current"], extra(del)["document"]["id"]]).toEqual(["stale_base", w.rev, "claude", w.stored, d.id]);
    // Restore at a stale base is refused too; at the current one it replaces.
    const now = await content.readDocument(env.ctx, ada, "docs/guide");
    expect(code(await fails(verbs.restoreFile(env.ctx, ada, { id: d.id!, file: "first-week/day-one.md", rev: `r${d.rev}`, bases: { "first-week/day-one.md": d.rev } })))).toBe("stale_base");
    const back = await verbs.restoreFile(env.ctx, ada, { id: d.id!, file: "first-week/day-one.md", rev: `r${d.rev}`, bases: { "first-week/day-one.md": now.rev } });
    expect(back.stored).toBe("---\ntitle: Day one\n---\n");
    // Delete document: every file at its base.
    const all = await content.readDocument(env.ctx, ada, "docs/guide");
    const files = ["index.md", "guide.md", "saved-copy.md", "first-week.md", "first-week/day-one.md"];
    await content.writeDoc(env.ctx, claude, { path: "docs/guide/guide.md", text: "---\ntitle: Field guide\n---\nNewer.\n", base_rev: "HEAD" });
    expect(code(await fails(verbs.deleteDocument(env.ctx, ada, { id: d.id!, bases: Object.fromEntries(files.map((f) => [f, all.rev])) })))).toBe("stale_base");
    const latest = await content.readDocument(env.ctx, ada, "docs/guide");
    const gone = await verbs.deleteDocument(env.ctx, ada, { id: d.id!, bases: Object.fromEntries(files.map((f) => [f, latest.rev])) });
    expect(gone.deleted.sort()).toEqual(files.map((f) => `docs/guide/${f}`).sort());
    // A conversion with a stale base.
    const s = await content.writeDoc(env.ctx, ada, { path: "docs/conv-stale.md", text: "A.\n" });
    await content.writeDoc(env.ctx, claude, { path: "docs/conv-stale.md", text: fm(`id: ${s.id}`, "B.\n"), base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: s.id!, change: { op: "add", title: "X" }, bases: { "conv-stale.md": s.rev } })))).toBe("stale_base");
  });
});

test("a renderDoc of a body starting with a blank line keeps it (I2: no front matter re-render drops a byte)", () => {
  expect(renderDoc({ title: "T" }, "\nBody.\n")).toBe("---\ntitle: T\n---\n\nBody.\n");
});

test("the CLI reaches every verb: doc-meta, doc-page add|rename|move|delete (a conversion first), doc-pages and doc-delete by ID", async () => {
  const app = buildApp(env.ctx);
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const token = await createSession(env.ctx, ada.memberId, "cli");
  const mue = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (exit !== 0) throw new Error(`mue ${args.join(" ")}: ${err}`);
    return out;
  };
  try {
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/cli-doc.md", text: "# CLI doc\n\nBody.\n" });
    expect(await mue("doc-meta", "docs/cli-doc.md", "--title", "CLI doc", "--add-tag", "maturity:draft", "--add-tag", "garden")).toContain("CLI doc  [maturity:draft, garden]");
    expect(await mue("doc-page", w.id!, "add", "--title", "Second")).toContain("docs/cli-doc/second.md");
    await mue("doc-page", w.id!, "add", "--title", "Third", "--after", "cli-doc.md");
    await mue("doc-page", w.id!, "rename", "third.md", "--title", "Middle");
    await mue("doc-page", w.id!, "move", "second.md", "--before", "cli-doc.md");
    await mue("doc-page", w.id!, "delete", "third.md");
    const tree = await mue("doc-pages", w.id!);
    expect(tree.trim().split("\n").slice(1).map((l) => l.trim().split(/\s+/)[0])).toEqual(["docs/cli-doc/second.md", "docs/cli-doc/cli-doc.md"]);
    await mue("doc-meta", w.id!, "--remove-tag", "garden");
    expect((await content.readDocument(env.ctx, ada, "docs/cli-doc")).tags).toEqual(["maturity:draft"]);
    expect(await mue("doc-delete", "--id", w.id!)).toContain("docs/cli-doc/index.md");
    expect(await (await repo()).read("docs/cli-doc/index.md")).toBeNull();
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gate #4: a path-form verb names the revision it read: a legacy file made again at that path is refused; a path Restore checks its bases", async () => {
  await raw({ "docs/gate4.md": "First file.\n" });
  await restart();
  const r1 = await content.readDoc(env.ctx, ada, "docs/gate4.md");
  await content.writeDoc(env.ctx, claude, { path: "docs/gate4.md", text: "Their edit.\n", base_rev: "HEAD" });
  const now = await content.readDoc(env.ctx, ada, "docs/gate4.md");
  // A Restore by path with a stale base: refused, never an overwrite of the unseen edit.
  const r = await http("POST", "/v1/docs/restore", { path: "docs/gate4.md", file: "gate4.md", rev: `r${r1.rev}`, bases: { "gate4.md": r1.rev } });
  expect([r.status, r.json["code"]]).toEqual([409, "stale_base"]);
  // The path deleted and made again: a meta by path from the old base is page_deleted.
  await raw({ "docs/gate4.md": null });
  await raw({ "docs/gate4.md": "Another file.\n" });
  await restart();
  const m = await http("POST", "/v1/docs/meta", { path: "docs/gate4.md", base_rev: `r${now.rev}`, title: "Mine" });
  expect([m.status, m.json["code"]]).toEqual([409, "page_deleted"]);
});


test("gate #2: a converted docs/index.md moves its body to index-2.md; a save bound to it is moved there, never to the manifest", async () => {
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/index.md", text: "# Home\n\nHome body.\n" });
  await verbs.changePages(env.ctx, claude, { id: w.id!, change: { op: "add", title: "Second" }, bases: { "index.md": w.rev } });
  const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/index.md", text: `---\nid: ${w.id}\n---\n# Home\n\nHome body, edited.\n`, base_rev: `r${w.rev}`, bind: { doc_id: w.id!, file: "index.md" } }));
  expect([code(e), extra(e)["moved_to"]]).toMatchObject(["target_moved", { path: "docs/index/index-2.md", file: "index-2.md", id: w.id }]);
  expect(extra(await fails(content.readDoc(env.ctx, ada, "docs/index.md")))["moved_to"]?.["path"]).toBe("docs/index/index-2.md");
});

test("gate #6: a receipt lost after its commit (the insert failed) is recovered from the commit: a create retried never makes a second document", async () => {
  const one = await http("POST", "/v1/docs/create", { create_key: "new:9:gate6", title: "Gate six", body: "Once.\n" });
  await env.sql`delete from doc_writes where write_id = 'new:9:gate6'`;
  const r = await http("GET", "/v1/docs/receipt?write_id=new:9:gate6");
  expect([r.status, r.json["path"], r.json["rev"]]).toEqual([200, one.json["path"], one.json["rev"]]);
  await env.sql`delete from doc_writes where write_id = 'new:9:gate6'`;
  const two = await http("POST", "/v1/docs/create", { create_key: "new:9:gate6", title: "Gate six", body: "Twice.\n" });
  expect([two.json["path"], two.json["replayed"]]).toEqual([one.json["path"], true]);
  expect((await content.listDocs(env.ctx, ada, { prefix: "docs/gate-six" })).length).toBe(1);
  // Another member's commit with the same trailer is not this writer's receipt.
  const t = await http("PUT", "/v1/docs/file", { path: "docs/gate6-save.md", text: "S.\n", write_id: "w-gate6" });
  await env.sql`delete from doc_writes where write_id = 'w-gate6'`;
  expect((await http("GET", "/v1/docs/receipt?write_id=w-gate6")).json["stored"]).toBe(t.json["stored"]);
});

test("gate #9: a save with broken YAML keeps the file's ID; the repair saves bound to it, keeping the same ID", async () => {
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/gate9.md", text: "---\ntitle: Fine\n---\nBody.\n" });
  const broken = `---\nid: ${w.id}\ntitle: [half\n---\nBody.\n`;
  const b = await content.writeDoc(env.ctx, ada, { path: "docs/gate9.md", text: broken, base_rev: `r${w.rev}`, bind: { doc_id: w.id!, file: "gate9.md" } });
  expect(b.stored).toBe(broken);
  expect((await verbs.readDocumentById(env.ctx, ada, w.id!)).path).toBe("docs/gate9.md");
  const fixed = await content.writeDoc(env.ctx, ada, { path: "docs/gate9.md", text: "---\ntitle: Fixed\n---\nBody.\n", base_rev: `r${b.rev}`, bind: { doc_id: w.id!, file: "gate9.md" } });
  expect([fixed.id, fixed.stored]).toEqual([w.id, `---\nid: ${w.id}\ntitle: Fixed\n---\nBody.\n`]);
});

test("a CRLF file converted stays CRLF: its pages' front matter takes the body's line ending (I9)", async () => {
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/crlf-conv.md", text: "---\r\ntitle: Win\r\n---\r\nLine one.\r\nLine two.\r\n" });
  const c = await verbs.changePages(env.ctx, ada, { id: w.id!, change: { op: "add", title: "Two", body: "B.\r\n" }, bases: { "crlf-conv.md": w.rev } }) as Record<string, any>;
  expect(c["stored"]["docs/crlf-conv/crlf-conv.md"]).toBe("---\r\ntitle: Win\r\n---\r\nLine one.\r\nLine two.\r\n");
  expect(c["stored"]["docs/crlf-conv/two.md"]).toBe("---\r\ntitle: Two\r\n---\r\nB.\r\n");
});

test("gate 2 #3: a lost receipt is recovered by its exact write_id, never a longer one's", async () => {
  const one = await http("PUT", "/v1/docs/file", { path: "docs/exact-1.md", text: "One.\n", write_id: "w-exact-1" });
  await http("PUT", "/v1/docs/file", { path: "docs/exact-10.md", text: "Ten.\n", write_id: "w-exact-10" });
  await env.sql`delete from doc_writes where write_id in ('w-exact-1', 'w-exact-10')`;
  expect((await http("GET", "/v1/docs/receipt?write_id=w-exact-1")).json["path"]).toBe("docs/exact-1.md");
  expect((await http("GET", "/v1/docs/receipt?write_id=w-exact-1")).json["stored"]).toBe(one.json["stored"]);
});

test("gate 2 #8: a title or rename intent names the revision it read: another writer's title change since is refused, never overwritten", async () => {
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/titled.md", text: "---\ntitle: Mine\n---\nB.\n" });
  await content.writeDoc(env.ctx, claude, { path: "docs/titled.md", text: `---\nid: ${w.id}\ntitle: Theirs\n---\nB.\n`, base_rev: "HEAD" });
  const m = await http("POST", "/v1/docs/meta", { id: w.id, base_rev: `r${w.rev}`, title: "Newer mine" });
  expect([m.status, m.json["code"], m.json["current"]?.["title"], m.json["author"]]).toEqual([409, "title_changed", "Theirs", "claude"]);
  // Tags are deltas: they need no base. A title from the current base goes through.
  expect((await http("POST", "/v1/docs/meta", { id: w.id, base_rev: `r${w.rev}`, add_tags: ["x"] })).status).toBe(200);
  const now = await content.readDoc(env.ctx, ada, "docs/titled.md");
  expect((await http("POST", "/v1/docs/meta", { id: w.id, base_rev: `r${now.rev}`, title: "Newer mine" })).json["parsed"]["title"]).toBe("Newer mine");
});

describe("gate round 3", () => {
  test("#1: a create with a non-ASCII title whose receipt row was lost is recovered from its commit, never made twice", async () => {
    const one = await http("POST", "/v1/docs/create", { create_key: "new:31:equipe", title: "Équipe", body: "Une.\n" });
    await env.sql`delete from doc_writes where write_id = 'new:31:equipe'`;
    const two = await http("POST", "/v1/docs/create", { create_key: "new:31:equipe", title: "Équipe", body: "Deux.\n" });
    expect([two.json["path"], two.json["replayed"]]).toEqual([one.json["path"], true]);
    expect((await (await repo()).list("docs/")).filter((p) => p.startsWith("docs/équipe"))).toEqual(["docs/équipe.md"]);
  });

  test("#2: a conversion's first page deleted and made again is another page: the old file's save is page_deleted, its read has no page", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/first.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Second" }, bases: { "first.md": d.rev } });
    const c = await content.readDocument(env.ctx, claude, "docs/first");
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "first.md" }, bases: { "first.md": c.rev } });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "First" } });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/first.md", text: `---\nid: ${d.id}\n---\nMine.\n`, base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "first.md" } }));
    expect(code(e)).toBe("page_deleted");
    expect((await content.readDocument(env.ctx, ada, "docs/first")).became).toMatchObject({ from: "docs/first.md", page: null });
  });

  test("#3 (rewritten for option B, rule 2): a title intent from before a conversion is refused document_moved", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/pre.md", text: "---\ntitle: Before\n---\nB.\n" });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "pre.md": d.rev } });
    await verbs.setMeta(env.ctx, claude, { id: d.id!, title: "Theirs" });
    const m = await http("POST", "/v1/docs/meta", { id: d.id, base_rev: `r${d.rev}`, title: "Mine" });
    expect([m.status, m.json["code"]]).toEqual([409, "document_moved"]);
  });

  test("#4: the backfill repairs a non-text id in place, never a second id key", async () => {
    await raw({ "docs/num-id.md": "---\nid: 42\ntitle: Numbered\n---\nB.\n" });
    await restart();
    const t = (await (await repo()).read("docs/num-id.md"))!;
    expect(t).toMatch(/^---\nid: doc_\w+\ntitle: Numbered\n---\nB\.\n$/);
  });
});

describe("gate round 4", () => {
  test("#1: a page deleted and made again with the same bytes is another page: a rename or delete from the old base is page_deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/same.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "same.md": d.rev } });
    const old = await content.readDocument(env.ctx, ada, "docs/same");
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": old.rev } });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" } });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": old.rev } })))).toBe("page_deleted");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, base_rev: `r${old.rev}`, change: { op: "rename", file: "two.md", title: "Deux" } })))).toBe("page_deleted");
  });

  test("#7 (rewritten for option B, rule 2): a title intent from before a conversion is refused document_moved, however the titles compare", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/untitled-shown.md", text: "No title here.\n" });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "untitled-shown.md": d.rev } });
    const m = await http("POST", "/v1/docs/meta", { id: d.id, base_rev: `r${d.rev}`, title: "Named now" });
    expect([m.status, m.json["code"]]).toEqual([409, "document_moved"]);
  });
});

test("gate round 5 #4: Apply title and tags takes them as the retained front matter has them: tags removed there are removed", async () => {
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/apply.md", text: "---\ntitle: T\ntags:\n  - a\n---\nB.\n" });
  const m = await http("POST", "/v1/docs/meta", { id: w.id, front: "---\ntitle: T2\n---\n" });
  expect(m.json["parsed"]).toEqual({ title: "T2", tags: [] });
  expect(m.json["stored"]).not.toContain("tags:");
});

test("gate round 6 #4: a merged save's receipt rebuilt from its commit still says it merged, and with whom", async () => {
  const a = await content.writeDoc(env.ctx, ada, { path: "docs/merge-r.md", text: "One.\n\nTwo.\n" });
  const t = await content.writeDoc(env.ctx, claude, { path: "docs/merge-r.md", text: `---\nid: ${a.id}\n---\nOne, theirs.\n\nTwo.\n`, base_rev: `r${a.rev}` });
  const w = await http("PUT", "/v1/docs/file", { path: "docs/merge-r.md", text: `---\nid: ${a.id}\n---\nOne.\n\nTwo, mine.\n`, base_rev: `r${a.rev}`, write_id: "w-merge-r" });
  await env.sql`delete from doc_writes where write_id = 'w-merge-r'`;
  const r = await http("GET", "/v1/docs/receipt?write_id=w-merge-r");
  expect([r.json["stored"], r.json["merged"], r.json["theirs"]]).toEqual([w.json["stored"], true, { rev: t.rev, author: "claude" }]);
});

describe("gate round 7", () => {
  test("#3: a page carrying another document's ID, removed from its manifest, is refused as a duplicate", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/owner-of-id.md", text: "Owner.\n" });
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/promote.md", text: "P.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "promote.md": d.rev } });
    await content.writeDoc(env.ctx, ada, { path: "docs/promote/kid.md", text: `---\nid: ${a.id}\ntitle: Kid\n---\nK.\n`, base_rev: "HEAD" });
    const idx = (await (await repo()).read("docs/promote/index.md"))!;
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/promote/index.md", text: idx.replace("  - file: kid.md\n", ""), base_rev: "HEAD" }));
    expect(code(e)).toBe("doc_id_taken");
  });

  test("#5 (low): a page's receipt rebuilt from its commit has no ID and no tags of its own", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/pagerec.md", text: "P.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "pagerec.md": d.rev } });
    const w = await http("PUT", "/v1/docs/file", { path: "docs/pagerec/kid.md", text: "---\ntitle: Kid\nid: doc_x\ntags: [a]\n---\nK.\n", base_rev: "HEAD", write_id: "w-pagerec" });
    await env.sql`delete from doc_writes where write_id = 'w-pagerec'`;
    const r = await http("GET", "/v1/docs/receipt?write_id=w-pagerec");
    expect([r.json["id"], r.json["parsed"]["tags"]]).toEqual([w.json["id"], w.json["parsed"]["tags"]]);
    expect(r.json["id"]).toBeNull();
  });
});

test("gate round 8 #2: one batch that unlists a page carrying another document's ID and edits its body is refused", async () => {
  const a = await content.writeDoc(env.ctx, ada, { path: "docs/id-owner-2.md", text: "Owner.\n" });
  const d = await content.writeDoc(env.ctx, ada, { path: "docs/promote2.md", text: "P.\n" });
  await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "promote2.md": d.rev } });
  await content.writeDoc(env.ctx, ada, { path: "docs/promote2/kid.md", text: `---\nid: ${a.id}\ntitle: Kid\n---\nK.\n`, base_rev: "HEAD" });
  const r = await repo();
  const idx = (await r.read("docs/promote2/index.md"))!;
  const rev = `r${await r.revOf(await r.head())}`;
  const e = await fails(content.writeBatch(env.ctx, ada, { files: {
    "docs/promote2/index.md": { text: idx.replace("  - file: kid.md\n", ""), base: rev },
    "docs/promote2/kid.md": { text: `---\nid: ${a.id}\ntitle: Kid\n---\nK, edited.\n`, base: rev },
  } }));
  expect(code(e)).toBe("doc_id_taken");
});

describe("gate round 9", () => {
  test("#1: a batch that breaks a holder's YAML and gives its ID to a new file is refused (the broken file still holds it)", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/holder9.md", text: "Holder.\n" });
    const r = await repo();
    const rev = `r${await r.revOf(await r.head())}`;
    const e = await fails(content.writeBatch(env.ctx, ada, { files: {
      "docs/holder9.md": { text: `---\nid: ${a.id}\ntitle: [half\n---\nHolder.\n`, base: rev },
      "docs/thief9.md": { text: `---\nid: ${a.id}\n---\nThief.\n`, base: null },
    } }));
    expect(code(e)).toBe("doc_id_taken");
  });

  test("#3: the CLI's doc-page delete sends the subtree's bases and scope", async () => {
    const src = await Bun.file(`${import.meta.dir}/../src/cli/main.ts`).text();
    expect(src).toContain("scope: subtree");
  });

  test("#4: batch keys are normalized before the manifest lookup: a page keeps its bytes", async () => {
    const page = "---\ntitle: P\n---\nPage.\n";
    const b = await content.writeBatch(env.ctx, ada, { files: {
      "/docs/norm9/index.md": { text: "---\ntitle: N\npages:\n  - file: page.md\n---\n", base: null },
      "docs/norm9/page.md": { text: page, base: null },
    } });
    expect(b.stored["docs/norm9/page.md"]).toBe(page);
  });

  test("#5: a converted document whose old path was used again: a save bound to it is moved to the page, not deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/reused9.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "reused9.md": d.rev } });
    await content.writeDoc(env.ctx, claude, { path: "docs/reused9.md", text: "Another document.\n" });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/reused9.md", text: `---\nid: ${d.id}\n---\nBody, mine.\n`, base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "reused9.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/reused9/reused9.md"]);
  });
});

describe("gate round 10", () => {
  test("#3: a repair through sync with the ID line left out keeps the document's ID", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/sync-fix.md", text: "Body.\n" });
    await content.writeDoc(env.ctx, ada, { path: "docs/sync-fix.md", text: `---\nid: ${a.id}\ntitle: [half\n---\nBody.\n`, base_rev: "HEAD" });
    const r = await repo();
    const b = await content.writeBatch(env.ctx, ada, { files: { "docs/sync-fix.md": { text: "---\ntitle: Fixed\n---\nBody.\n", base: `r${await r.revOf(await r.head())}` } } });
    expect(b.stored["docs/sync-fix.md"]).toBe(`---\nid: ${a.id}\ntitle: Fixed\n---\nBody.\n`);
  });

  test("#4: a page HEAD lists but a stale submitted manifest does not gets no ID line", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/stale-man.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "stale-man.md": d.rev } });
    const r = await repo();
    const before = `r${await r.revOf(await r.head())}`;
    const oldIdx = (await r.read("docs/stale-man/index.md"))!;
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Three" } });
    const page = "---\ntitle: Three\n---\nMine.\n";
    const b = await content.writeBatch(env.ctx, ada, { files: {
      "docs/stale-man/index.md": { text: oldIdx.replace("title: stale-man", "title: Stale man"), base: before },
      "docs/stale-man/three.md": { text: page, base: `r${await r.revOf(await r.head())}` },
    } });
    expect(b.stored["docs/stale-man/three.md"]).toBe(page);
  });

  test("#5: restoring a revision whose front matter did not parse restores its bytes as they were", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/restore-bad.md", text: "Body.\n" });
    const bad = await content.writeDoc(env.ctx, ada, { path: "docs/restore-bad.md", text: `---\nid: ${a.id}\ntitle: [half\n---\nBody.\n`, base_rev: "HEAD" });
    await content.writeDoc(env.ctx, ada, { path: "docs/restore-bad.md", text: `---\nid: ${a.id}\ntitle: Fixed\n---\nBody.\n`, base_rev: "HEAD" });
    const now = await content.readDoc(env.ctx, ada, "docs/restore-bad.md");
    const r = await verbs.restoreFile(env.ctx, ada, { id: a.id!, file: "restore-bad.md", rev: `r${bad.rev}`, bases: { "restore-bad.md": now.rev } });
    expect(r.stored).toBe(bad.stored);
    expect((await verbs.readDocumentById(env.ctx, ada, a.id!)).path).toBe("docs/restore-bad.md");
  });
});

test("gate round 10 #1: doc-page delete --base takes its subtree at that base: a sibling moved under it since is refused", async () => {
  const app = buildApp(env.ctx);
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const token = await createSession(env.ctx, ada.memberId, "cli");
  const mue = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  };
  try {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/cli-base.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Sib" }, bases: { "cli-base.md": d.rev } });
    const at = await content.readDocument(env.ctx, ada, "docs/cli-base");
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "move", file: "sib.md", into: "cli-base.md" } });
    const r = await mue("doc-page", d.id!, "delete", "cli-base.md", "--base", `r${at.rev}`);
    expect([r.exit !== 0, r.err.includes("page_added") || r.err.includes("added")]).toEqual([true, true]);
    expect(await (await repo()).read("docs/cli-base/sib.md")).not.toBeNull();
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("gate round 11", () => {
  test("#1: restoring a revision from before the backfill gives it the document's ID, even while its YAML is broken now", async () => {
    await raw({ "docs/prebf.md": "Before IDs.\n" });
    const first = (await (await repo()).log(null, 1))[0]!.rev!;
    await restart();
    const now = await content.readDoc(env.ctx, ada, "docs/prebf.md");
    await content.writeDoc(env.ctx, ada, { path: "docs/prebf.md", text: `---\nid: ${now.id}\ntitle: [half\n---\nBefore IDs.\n`, base_rev: "HEAD" });
    const cur = await content.readDoc(env.ctx, ada, "docs/prebf.md");
    const r = await verbs.restoreFile(env.ctx, ada, { id: now.id!, file: "prebf.md", rev: `r${first}`, bases: { "prebf.md": cur.rev } });
    expect(r.stored).toBe(`---\nid: ${now.id}\n---\nBefore IDs.\n`);
    expect((await verbs.readDocumentById(env.ctx, ada, now.id!)).path).toBe("docs/prebf.md");
  });

  test("#2: a batch that unlists a page and edits it makes it a standalone document with an ID", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/unlist.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "unlist.md": d.rev } });
    const r = await repo();
    const rev = `r${await r.revOf(await r.head())}`;
    const idx = (await r.read("docs/unlist/index.md"))!;
    const b = await content.writeBatch(env.ctx, ada, { files: {
      "docs/unlist/index.md": { text: idx.replace("  - file: kid.md\n", ""), base: rev },
      "docs/unlist/kid.md": { text: "---\ntitle: Kid\n---\nOn its own now.\n", base: rev },
    } });
    expect(b.stored["docs/unlist/kid.md"]).toMatch(/^---\nid: doc_\w+\ntitle: Kid\n---\nOn its own now\.\n$/);
  });
});

test("gate round 12 #2: unlisting a page from its manifest alone (its file untouched) gives it an ID in the same commit", async () => {
  const d = await content.writeDoc(env.ctx, ada, { path: "docs/unlist2.md", text: "B.\n" });
  await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "unlist2.md": d.rev } });
  const r = await repo();
  const idx = (await r.read("docs/unlist2/index.md"))!;
  const w = await content.writeDoc(env.ctx, ada, { path: "docs/unlist2/index.md", text: idx.replace("  - file: kid.md\n", ""), base_rev: "HEAD" });
  const kid = (await r.read("docs/unlist2/kid.md"))!;
  expect(kid).toMatch(/^---\nid: doc_\w+\ntitle: Kid\n---\n$/);
  expect((await r.log("docs/unlist2/kid.md", 1))[0]!.rev).toBe(w.rev);
});

describe("gate round 13", () => {
  test("#2: a lost receipt of a manifest save that also promoted a page is rebuilt for the manifest, not the page", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/rec13.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "rec13.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/rec13/index.md"))!;
    const w = await http("PUT", "/v1/docs/file", { path: "docs/rec13/index.md", text: idx.replace("  - file: kid.md\n", ""), base_rev: "HEAD", doc_id: d.id, file: "index.md", write_id: "w-rec13" });
    await env.sql`delete from doc_writes where write_id = 'w-rec13'`;
    const got = await http("GET", "/v1/docs/receipt?write_id=w-rec13");
    expect([got.json["path"], got.json["stored"]]).toEqual(["docs/rec13/index.md", w.json["stored"]]);
  });

  test("#3: mue sync push of a manifest edit takes the page the server promoted, never throwing after the commit", async () => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      const d = await content.writeDoc(env.ctx, ada, { path: "docs/sync13.md", text: "B.\n" });
      await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "sync13.md": d.rev } });
      const c = new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli"));
      await sync(c, { sub: "checkout", dir, prefix: "docs/sync13/" });
      const idx = await Bun.file(`${dir}/docs/sync13/index.md`).text();
      await Bun.write(`${dir}/docs/sync13/index.md`, idx.replace("  - file: kid.md\n", ""));
      const r = await sync(c, { sub: "push", dir });
      expect(r.ok).toBe(true);
      expect(await Bun.file(`${dir}/docs/sync13/kid.md`).text()).toMatch(/^---\nid: doc_\w+\ntitle: Kid\n---\n$/);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("gate round 14 #1: mue sync push never overwrites an untracked local file at a path the server added to its commit", async () => {
  const { sync } = await import("../src/cli/sync.ts");
  const { Client } = await import("../src/cli/client.ts");
  const app = buildApp(env.ctx);
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  try {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/sync14.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "sync14.md": d.rev } });
    const c = new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli"));
    // The checkout skips the page, so a local file at its path is untracked.
    await sync(c, { sub: "checkout", dir, prefix: "docs/sync14/index.md" });
    const idx = await Bun.file(`${dir}/docs/sync14/index.md`).text();
    await Bun.write(`${dir}/docs/sync14/index.md`, idx.replace("  - file: kid.md\n", ""));
    const r = sync(c, { sub: "push", dir });
    await Bun.write(`${dir}/docs/sync14/kid.md`, "Mine, untracked.\n");
    const out = await r;
    expect(await Bun.file(`${dir}/docs/sync14/kid.md`).text()).toBe("Mine, untracked.\n");
    expect(await Bun.file(`${dir}/docs/sync14/kid.md.mue-remote`).exists()).toBe(true);
    expect(out.ok).toBe(false);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("gate round 15", () => {
  const cli = async (fn: (c: any, sync: any, dir: string) => Promise<void>) => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      await fn(new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli")), sync, dir);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("#1: mue sync push never overwrites text typed into a file while the push was in flight", () => cli(async (c, sync, dir) => {
    await content.writeDoc(env.ctx, ada, { path: "docs/sync15/seed.md", text: "Seed.\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/sync15/" });
    await Bun.write(`${dir}/docs/sync15/new.md`, "Hello.\n");
    const r = sync(c, { sub: "push", dir });
    await Bun.write(`${dir}/docs/sync15/new.md`, "Hello.\nTyped during the push.\n");
    const out = await r;
    expect(await Bun.file(`${dir}/docs/sync15/new.md`).text()).toBe("Hello.\nTyped during the push.\n");
    expect(await Bun.file(`${dir}/docs/sync15/new.md.mue-remote`).text()).toMatch(/^---\nid: doc_/);
    expect(out.ok).toBe(false);
  }));

  test("#2: mue sync resolve bases the merge on the revision of the server copy, so a later edit is kept on push", () => cli(async (c, sync, dir) => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/sync15r.md", text: "L1\nL2\nL3\nL4\nL5\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/sync15r.md" });
    const t1 = a.stored.replace("L1\n", "T1\n");
    const b = await content.writeDoc(env.ctx, ada, { path: "docs/sync15r.md", text: t1, base_rev: `r${a.rev}` });
    const f = `${dir}/docs/sync15r.md`;
    await Bun.write(f, a.stored.replace("L1\n", "M1\n"));
    expect((await sync(c, { sub: "pull", dir })).ok).toBe(false);
    await content.writeDoc(env.ctx, ada, { path: "docs/sync15r.md", text: b.stored.replace("L5\n", "T5\n"), base_rev: `r${b.rev}` });
    // Merged by hand against the server copy (T1, M1 kept), then resolved and pushed.
    await Bun.write(f, a.stored.replace("L1\n", "T1\nM1\n"));
    await sync(c, { sub: "resolve", dir, path: "docs/sync15r.md" });
    expect((await sync(c, { sub: "push", dir })).ok).toBe(true);
    const text = (await content.readDoc(env.ctx, ada, "docs/sync15r.md")).text;
    expect(text).toContain("T1\nM1\n");
    expect(text).toContain("T5\n");
  }));
});

describe("gate round 16", () => {
  const cli = async (fn: (c: any, sync: any, dir: string) => Promise<void>) => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      await fn(new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli")), sync, dir);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("#1: mue sync pull never overwrites or removes a file changed while the pull was in flight", () => cli(async (c, sync, dir) => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/pull16/a.md", text: "A.\n" });
    const b = await content.writeDoc(env.ctx, ada, { path: "docs/pull16/b.md", text: "B.\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/pull16/" });
    await content.writeDoc(env.ctx, ada, { path: "docs/pull16/a.md", text: a.stored.replace("A.", "Theirs."), base_rev: `r${a.rev}` });
    await content.deleteDoc(env.ctx, ada, "docs/pull16/b.md", `r${b.rev}`);
    const r = sync(c, { sub: "pull", dir });
    await Bun.write(`${dir}/docs/pull16/a.md`, `${a.stored}Mine, during the pull.\n`);
    await Bun.write(`${dir}/docs/pull16/b.md`, `${b.stored}Mine too.\n`);
    const out = await r;
    expect(await Bun.file(`${dir}/docs/pull16/a.md`).text()).toBe(`${a.stored}Mine, during the pull.\n`);
    expect(await Bun.file(`${dir}/docs/pull16/a.md.mue-remote`).text()).toContain("Theirs.");
    expect(await Bun.file(`${dir}/docs/pull16/b.md`).text()).toBe(`${b.stored}Mine too.\n`);
    expect(out.ok).toBe(false);
  }));

  test("#3: a new document whose Raw front matter is a YAML scalar is refused with a code, not a server error", async () => {
    const e = await fails(verbs.createDocument(env.ctx, ada, { create_key: "wr_scalar16", title: "Scalar", body: "---\nhello\n---\nBody.\n" }));
    expect([(e as Problem).status, code(e)]).toEqual([422, "front_matter_invalid"]);
    const again = await fails(verbs.createDocument(env.ctx, ada, { create_key: "wr_scalar16", title: "Scalar", body: "---\n- a\n---\nBody.\n" }));
    expect(code(again)).toBe("front_matter_invalid");
  });

  test("#4: a move or add whose page or anchor was deleted and made again under the same name since it was chosen is refused", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/replaced16.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "replaced16.md": d.rev } });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Three" } });
    const seenAt = (c as { document: { rev: number } }).document.rev;
    const seen = { "index.md": seenAt, "replaced16.md": seenAt, "two.md": seenAt, "three.md": seenAt };
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": seenAt } });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" } });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, seen, change: { op: "move", file: "two.md", before: "replaced16.md" } })))).toBe("anchor_gone");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, seen, change: { op: "move", file: "three.md", after: "two.md" } })))).toBe("anchor_gone");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, seen, change: { op: "add", title: "Four", after: "two.md" } })))).toBe("anchor_gone");
    // Seen as it is now, the move goes.
    const now = (await content.readDocument(env.ctx, ada, "docs/replaced16")).rev;
    await verbs.changePages(env.ctx, ada, { id: d.id!, seen: { ...seen, "two.md": now }, change: { op: "move", file: "two.md", before: "replaced16.md" } });
  });

  test("#5: mue sync resolve to the original checkout bytes is pushed, not reported as nothing to push; a sidecar with no revision is refused", () => cli(async (c, sync, dir) => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/res16.md", text: "One.\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/res16.md" });
    await content.writeDoc(env.ctx, ada, { path: "docs/res16.md", text: a.stored.replace("One.", "Theirs."), base_rev: `r${a.rev}` });
    const f = `${dir}/docs/res16.md`;
    await Bun.write(f, a.stored.replace("One.", "Mine."));
    expect((await sync(c, { sub: "pull", dir })).ok).toBe(false);
    await Bun.write(f, a.stored);
    expect((await sync(c, { sub: "resolve", dir, path: "docs/res16.md" })).ok).toBe(true);
    const out = await sync(c, { sub: "push", dir });
    expect([out.ok, out.text.startsWith("pushed")]).toEqual([true, true]);
    expect((await content.readDoc(env.ctx, ada, "docs/res16.md")).text).toBe(a.stored);
    await Bun.write(`${f}.mue-remote`, "Hand-made.\n");
    expect((await sync(c, { sub: "resolve", dir, path: "docs/res16.md" })).ok).toBe(false);
  }));
});

describe("gate round 17", () => {
  const cli = async (fn: (c: any, sync: any, dir: string) => Promise<void>) => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      await fn(new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli")), sync, dir);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("#2: a page rename or a CLI title on a file whose front matter is a YAML scalar is refused with a code, not a server error", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/scalar17.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "scalar17.md": d.rev } });
    const page = await content.writeDoc(env.ctx, ada, { path: "docs/scalar17/two.md", text: "---\njust words\n---\nTwo.\n", base_rev: "HEAD" });
    const e = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "rename", file: "two.md", title: "Deux" }, base_rev: `r${page.rev}`, write_id: "wr_scalar17a" }));
    expect([(e as Problem).status, code(e)]).toEqual([422, "front_matter_invalid"]);
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/scalar17c.md", text: "---\n42\n---\nC.\n", title: "Titled" })))).toBe("front_matter_invalid");
  });

  test("#3: mue sync pull refreshes a server copy left waiting, with its revision, and never replaces the working file under it", () => cli(async (c, sync, dir) => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/legacy17.md", text: "One.\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/legacy17.md" });
    await content.writeDoc(env.ctx, ada, { path: "docs/legacy17.md", text: a.stored.replace("One.", "Theirs."), base_rev: `r${a.rev}` });
    const f = `${dir}/docs/legacy17.md`;
    // A copy from an older mue sync: no revision recorded. The working file is the checkout's bytes.
    await Bun.write(`${f}.mue-remote`, "Old copy.\n");
    expect((await sync(c, { sub: "resolve", dir, path: "docs/legacy17.md" })).ok).toBe(false);
    expect((await sync(c, { sub: "pull", dir })).ok).toBe(false);
    expect(await Bun.file(f).text()).toBe(a.stored);
    expect(await Bun.file(`${f}.mue-remote`).text()).toContain("Theirs.");
    expect((await sync(c, { sub: "resolve", dir, path: "docs/legacy17.md" })).ok).toBe(true);
    expect((await sync(c, { sub: "push", dir })).ok).toBe(true);
    expect((await content.readDoc(env.ctx, ada, "docs/legacy17.md")).text).toBe(a.stored);
  }));

  test("#5 and the pre-existing gap: a file deleted during a push is reported D; a deleted file with a server copy waiting is shown and not pushed", () => cli(async (c, sync, dir) => {
    const seed = await content.writeDoc(env.ctx, ada, { path: "docs/del17/seed.md", text: "Seed.\n" });
    await sync(c, { sub: "checkout", dir, prefix: "docs/del17/" });
    await Bun.write(`${dir}/docs/del17/new.md`, "---\nid: doc_del17new\n---\nNew.\n");
    const r = sync(c, { sub: "push", dir });
    rmSync(`${dir}/docs/del17/new.md`);
    expect((await r).text).toContain("D docs/del17/new.md: deleted here during the push");
    await Bun.write(`${dir}/docs/del17/seed.md.mue-remote`, "Theirs.\n");
    rmSync(`${dir}/docs/del17/seed.md`);
    expect((await sync(c, { sub: "status", dir })).text).toContain("C docs/del17/seed.md");
    expect((await sync(c, { sub: "push", dir })).ok).toBe(false);
    expect((await content.readDoc(env.ctx, ada, "docs/del17/seed.md")).text).toBe(seed.stored);
  }));
});

describe("gate round 18", () => {
  const cli = async (fn: (c: any, sync: any, dir: string) => Promise<void>) => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      await fn(new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli")), sync, dir);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("#3: a page two manifests list is refused at the write, and a delete of a page another manifest lists too is refused", async () => {
    const outer = "---\nid: doc_outer18\ntitle: Outer\npages:\n  - file: inner/shared.md\n---\n";
    const inner = "---\nid: doc_inner18\ntitle: Inner\npages:\n  - file: shared.md\n---\n";
    const page = "---\ntitle: Shared\n---\nShared.\n";
    const e = await fails(content.writeBatch(env.ctx, ada, { files: { "docs/outer18/index.md": { text: outer, base: null }, "docs/outer18/inner/index.md": { text: inner, base: null }, "docs/outer18/inner/shared.md": { text: page, base: null } } } as any));
    expect(code(e)).toBe("page_shared");
    // The same state made by hand (git, a pre-v2 server): the delete from one document is refused.
    const repo = await content.workspace(env.ctx);
    await repo.writeNow({ "docs/outer18/index.md": outer, "docs/outer18/inner/index.md": inner, "docs/outer18/inner/shared.md": page }, { handle: "test", id: null }, "Shared page by hand", null, { ...content.planHooks(env.ctx, repo, ada), validateAll: async () => {} });
    const rev = (await repo.revOf(await repo.head()))!;
    const d = await fails(verbs.changePages(env.ctx, ada, { id: "doc_outer18", change: { op: "delete", file: "inner/shared.md" }, bases: { "inner/shared.md": rev }, seen: { "inner/shared.md": rev } }));
    expect(code(d)).toBe("page_shared");
    expect(await repo.read("docs/outer18/inner/shared.md")).toBe(page);
  });

  test("#6: clearing a page title on YAML list front matter is refused, not a silent success", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/list18.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "list18.md": d.rev } });
    const page = await content.writeDoc(env.ctx, ada, { path: "docs/list18/two.md", text: "---\n- a\n---\nTwo.\n", base_rev: "HEAD" });
    const e = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "rename", file: "two.md", title: "" }, base_rev: `r${page.rev}`, write_id: "wr_list18" }));
    expect(code(e)).toBe("front_matter_invalid");
  });

  test("#5 and the pre-existing gap: a page deleted locally during a push that unlisted it stays deleted (D); a waiting copy with no working file shows in status", () => cli(async (c, sync, dir) => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/unlist18.md", text: "B.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Kid" }, bases: { "unlist18.md": d.rev } });
    await sync(c, { sub: "checkout", dir, prefix: "docs/unlist18/" });
    const idx = await Bun.file(`${dir}/docs/unlist18/index.md`).text();
    await Bun.write(`${dir}/docs/unlist18/index.md`, idx.replace("  - file: kid.md\n", ""));
    const r = sync(c, { sub: "push", dir });
    rmSync(`${dir}/docs/unlist18/kid.md`);
    const out = await r;
    expect(existsSync(`${dir}/docs/unlist18/kid.md`)).toBe(false);
    expect(out.text).toContain("D docs/unlist18/kid.md");
    expect((await sync(c, { sub: "status", dir })).text).toContain("D docs/unlist18/kid.md");
    await Bun.write(`${dir}/docs/unlist18/other.md.mue-remote`, "Theirs.\n");
    expect((await sync(c, { sub: "status", dir })).text).toContain("C docs/unlist18/other.md");
  }));
});

describe("gate round 19", () => {
  test("pre-existing: a file made again locally while its deletion was pushed is kept and reported A", async () => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      const c = new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli"));
      await content.writeDoc(env.ctx, ada, { path: "docs/again19/a.md", text: "A.\n" });
      await sync(c, { sub: "checkout", dir, prefix: "docs/again19/" });
      rmSync(`${dir}/docs/again19/a.md`);
      const r = sync(c, { sub: "push", dir });
      await Bun.write(`${dir}/docs/again19/a.md`, "Made again.\n");
      const out = await r;
      expect(out.text).toContain("A docs/again19/a.md: made again here during the push");
      expect(await Bun.file(`${dir}/docs/again19/a.md`).text()).toBe("Made again.\n");
      expect((await sync(c, { sub: "status", dir })).text).toContain("A docs/again19/a.md");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("#1: deleting a document whose page another manifest lists too is refused, and nothing is deleted", async () => {
    const outer = "---\nid: doc_outer19\ntitle: Outer\npages:\n  - file: inner/shared.md\n---\n";
    const inner = "---\nid: doc_inner19\ntitle: Inner\npages:\n  - file: shared.md\n---\n";
    const page = "---\ntitle: Shared\n---\nShared.\n";
    const repo = await content.workspace(env.ctx);
    await repo.writeNow({ "docs/outer19/index.md": outer, "docs/outer19/inner/index.md": inner, "docs/outer19/inner/shared.md": page }, { handle: "test", id: null }, "Shared page by hand", null, { ...content.planHooks(env.ctx, repo, ada), validateAll: async () => {} });
    const rev = (await repo.revOf(await repo.head()))!;
    const e = await fails(verbs.deleteDocument(env.ctx, ada, { id: "doc_outer19", bases: { "index.md": rev, "inner/shared.md": rev } }));
    expect(code(e)).toBe("page_shared");
    expect([await repo.read("docs/outer19/index.md"), await repo.read("docs/outer19/inner/shared.md")]).toEqual([outer, page]);
  });

  test("#3: a title from before another writer renamed the file with docs.batch is refused (document_moved since option B, rule 2), not written over theirs", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/batchmove19.md", text: "---\ntitle: Ours\n---\nBody.\n" });
    const moved = d.stored.replace("title: Ours", "title: Theirs");
    await content.writeBatch(env.ctx, claude, { files: { "docs/batchmove19.md": { text: null, base: `r${d.rev}` }, "docs/batchmove19-moved.md": { text: moved, base: null } } });
    const e = await fails(verbs.setMeta(env.ctx, ada, { id: d.id!, title: "Mine", base_rev: `r${d.rev}`, write_id: "wr_batchmove19" } as any));
    expect(code(e)).toBe("document_moved");
    expect((await content.readDoc(env.ctx, ada, "docs/batchmove19-moved.md")).text).toBe(moved);
  });
});

describe("gate round 20", () => {
  test("#4: a title whose base path held another document then is refused (document_moved since option B, rule 2), not compared with that document's title", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/swap20a.md", text: "---\ntitle: Ours\n---\nA.\n" });
    const b = await content.writeDoc(env.ctx, ada, { path: "docs/swap20b.md", text: "---\ntitle: Theirs\n---\nB.\n" });
    const theirs = a.stored.replace("title: Ours", "title: Theirs");
    // B deleted, then A moved onto B's path in one commit (a move: some file holds A's ID in every commit).
    const gone = await content.writeBatch(env.ctx, claude, { files: { "docs/swap20b.md": { text: null, base: `r${b.rev}` } } });
    await content.writeBatch(env.ctx, claude, { files: { "docs/swap20a.md": { text: null, base: `r${gone.rev}` }, "docs/swap20b.md": { text: theirs, base: null } } });
    const e = await fails(verbs.setMeta(env.ctx, ada, { id: a.id!, title: "Mine", base_rev: `r${b.rev}`, write_id: "wr_swap20" } as any));
    expect(code(e)).toBe("document_moved");
    expect((await content.readDoc(env.ctx, ada, "docs/swap20b.md")).text).toBe(theirs);
  });

  test("#5 (rewritten for option B, rule 2, and gate round 35 #10): a tag change from before another writer moved the file follows the ID", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/tagmove20.md", text: "---\ntitle: Kept\n---\nBody.\n" });
    await content.writeBatch(env.ctx, claude, { files: { "docs/tagmove20.md": { text: null, base: `r${d.rev}` }, "docs/tagmove20-moved.md": { text: d.stored, base: null } } });
    await verbs.setMeta(env.ctx, ada, { id: d.id!, add_tags: ["garden"], base_rev: `r${d.rev}`, write_id: "wr_tagmove20" } as any);
    expect(await content.readDoc(env.ctx, ada, "docs/tagmove20-moved.md")).toMatchObject({ title: "Kept", tags: ["garden"] });
  });

  test("#6: a save to a file renamed under its ID, whose old path now holds another document, says target_moved, not page_deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/reused20.md", text: "Body.\n" });
    await content.writeBatch(env.ctx, claude, { files: { "docs/reused20.md": { text: null, base: `r${d.rev}` }, "docs/reused20-moved.md": { text: d.stored, base: null } } });
    await content.writeDoc(env.ctx, claude, { path: "docs/reused20.md", text: "Another document.\n" });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/reused20.md", text: d.stored.replace("Body.", "Mine."), base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "reused20.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/reused20-moved.md"]);
  });
});

describe("gate round 21", () => {
  test("#1: a save to a path reused after its file was renamed then converted is page_deleted, never sent to a page that shares its name", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/rc21a.md", text: "Body.\n" });
    await content.writeBatch(env.ctx, claude, { files: { "docs/rc21a.md": { text: null, base: `r${d.rev}` }, "docs/rc21b.md": { text: d.stored, base: null } } });
    const b = await content.readDocument(env.ctx, claude, "docs/rc21b.md");
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Rc21a" }, bases: { "rc21b.md": b.rev } });
    expect(await (await content.workspace(env.ctx)).read("docs/rc21b/rc21a.md")).not.toBeNull();
    await content.writeDoc(env.ctx, claude, { path: "docs/rc21a.md", text: "Another document.\n" });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/rc21a.md", text: d.stored.replace("Body.", "Mine."), base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "rc21a.md" } }));
    expect(code(e)).toBe("page_deleted");
    expect((await content.readDoc(env.ctx, ada, "docs/rc21b/rc21a.md")).text).not.toContain("Mine.");
  });

  test("#2: a save to a page whose folder was moved in one commit, ID kept, answers target_moved to the same page", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/fm21.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "fm21.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const rev = `r${c.document.rev}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/fm21/")) { files[p] = { text: null, base: rev }; files[p.replace("docs/fm21/", "docs/fm21-moved/")] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
    const two = (await repo.read("docs/fm21-moved/two.md"))!;
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/fm21/two.md", text: `${two}Mine.\n`, base_rev: rev, bind: { doc_id: d.id!, file: "two.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/fm21-moved/two.md"]);
  });
});

describe("gate round 22", () => {
  test("#2: a page deleted and made again, then its folder moved: a save from before the deletion is page_deleted, not sent to the new page", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/fr22.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "fr22.md": d.rev } }) as { document: { rev: number } };
    const base = `r${c.document.rev}`;
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": c.document.rev } });
    await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "add", title: "Two" } });
    const repo = await content.workspace(env.ctx);
    const rev = `r${await repo.revOf(await repo.head())}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/fr22/")) { files[p] = { text: null, base: rev }; files[p.replace("docs/fr22/", "docs/fr22-moved/")] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/fr22/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: base, bind: { doc_id: d.id!, file: "two.md" } }));
    expect(code(e)).toBe("page_deleted");
  });

  test("#3: a by-ID read of a deleted document says the revision it was resolved at", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/gone22.md", text: "Body.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/gone22.md", `r${d.rev}`);
    const repo = await content.workspace(env.ctx);
    const e = await fails(verbs.readDocumentById(env.ctx, ada, d.id!));
    expect([code(e), extra(e)["at_rev"]]).toEqual(["deleted", await repo.revOf(await repo.head())]);
  });
});

describe("gate round 23", () => {
  const moveUp = async (from: string, to: string) => {
    const repo = await content.workspace(env.ctx);
    const rev = `r${await repo.revOf(await repo.head())}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list(`${from}/`)) { files[p] = { text: null, base: rev }; files[`${to}/${p.slice(from.length + 1)}`] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
  };
  const nested = async (name: string) => {
    const d = await content.writeDoc(env.ctx, ada, { path: `docs/${name}/inner.md`, text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "inner.md": d.rev } }) as { document: { rev: number } };
    return { d, base: c.document.rev };
  };

  test("#2: a folder moved into its parent: a save from before its page was deleted and made again is page_deleted; an intact page follows", async () => {
    const a = await nested("up23a");
    await verbs.changePages(env.ctx, claude, { id: a.d.id!, change: { op: "delete", file: "two.md" }, bases: { "two.md": a.base } });
    await verbs.changePages(env.ctx, claude, { id: a.d.id!, change: { op: "add", title: "Two" } });
    await moveUp("docs/up23a/inner", "docs/up23a");
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/up23a/inner/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: `r${a.base}`, bind: { doc_id: a.d.id!, file: "two.md" } }));
    expect(code(e)).toBe("page_deleted");
    const b = await nested("up23b");
    await moveUp("docs/up23b/inner", "docs/up23b");
    const f = await fails(content.writeDoc(env.ctx, ada, { path: "docs/up23b/inner/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: `r${b.base}`, bind: { doc_id: b.d.id!, file: "two.md" } }));
    expect([code(f), extra(f)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/up23b/two.md"]);
  });

  test("model seed 20340, server side: a page saved while its manifest does not parse is refused (manifest_unreadable), never sent to the manifest", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/broken23.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "broken23.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const idx = (await repo.read("docs/broken23/index.md"))!;
    await content.writeDoc(env.ctx, ada, { path: "docs/broken23/index.md", text: idx.replace("  - file: two.md", "note: x\n  - file: two.md"), base_rev: "HEAD" });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/broken23/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: `r${c.document.rev}`, bind: { doc_id: d.id!, file: "two.md" } }));
    expect(code(e)).toBe("manifest_unreadable");
  });
});

describe("gate round 24", () => {
  test("#2: a batch that deletes a multi-page document and gives its ID to a single file: a page's save is page_deleted, not sent there", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/b24.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "b24.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const rev = `r${c.document.rev}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/b24/")) files[p] = { text: null, base: rev };
    files["docs/b24-single.md"] = { text: `---\nid: ${d.id}\ntitle: Single\n---\nSingle body.\n`, base: null };
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/b24/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: rev, bind: { doc_id: d.id!, file: "two.md" } }));
    expect(code(e)).toBe("page_deleted");
    expect((await content.readDoc(env.ctx, ada, "docs/b24-single.md")).text).toContain("Single body.");
  });

  test("#1, server side: target_moved names the destination's bytes and revision as verified", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/tm24.md", text: "Body.\n" });
    await content.writeBatch(env.ctx, claude, { files: { "docs/tm24.md": { text: null, base: `r${d.rev}` }, "docs/tm24-moved.md": { text: d.stored, base: null } } });
    const repo = await content.workspace(env.ctx);
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/tm24.md", text: d.stored.replace("Body.", "Mine."), base_rev: `r${d.rev}`, bind: { doc_id: d.id!, file: "tm24.md" } }));
    expect([code(e), extra(e)["moved_to"]]).toMatchObject(["target_moved", { path: "docs/tm24-moved.md", rev: await repo.revOf(await repo.head()), text: d.stored }]);
  });
});

describe("gate round 25", () => {
  test("#1: a page that a batch made a standalone document at its own path: a save from the old page editor is page_deleted", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/p25.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "p25.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const rev = `r${c.document.rev}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/p25/")) files[p] = { text: null, base: rev };
    files["docs/p25/two.md"] = { text: `---\nid: ${d.id}\ntitle: Standalone\n---\nStandalone body.\n`, base: rev };
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/p25/two.md", text: "---\ntitle: Two\n---\nMine.\n", base_rev: rev, bind: { doc_id: d.id!, file: "two.md" } }));
    expect(code(e)).toBe("page_deleted");
    expect((await content.readDoc(env.ctx, ada, "docs/p25/two.md")).text).toContain("Standalone body.");
  });
});

describe("gate round 26", () => {
  test("#4: a save of a folder's index.md after the folder moved in one commit answers target_moved to the moved manifest", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/im26.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "im26.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const rev = `r${c.document.rev}`;
    const idx = (await repo.read("docs/im26/index.md"))!;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/im26/")) { files[p] = { text: null, base: rev }; files[p.replace("docs/im26/", "docs/im26-moved/")] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/im26/index.md", text: idx.replace("pages:", "note: mine\npages:"), base_rev: rev, bind: { doc_id: d.id!, file: "index.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/im26-moved/index.md"]);
  });

  test("#2, server side: became says since when the converted file existed", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/since26.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "since26.md": d.rev } });
    const doc = await content.readDocument(env.ctx, ada, "docs/since26/index.md");
    expect(doc.became).toMatchObject({ from: "docs/since26.md", since: d.rev });
  });
});

describe("retired IDs (after gate round 27)", () => {
  test("a deleted document's ID given to a new file later, elsewhere or at its path, is refused (doc_id_retired); round 27 #2 and #3", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/ret1.md", text: "Body.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/ret1.md", `r${d.rev}`);
    expect(code(await fails(content.writeDoc(env.ctx, claude, { path: "docs/ret1-elsewhere.md", text: d.stored })))).toBe("doc_id_retired");
    expect(code(await fails(content.writeBatch(env.ctx, claude, { files: { "docs/ret1.md": { text: d.stored, base: null } } })))).toBe("doc_id_retired");
    // Without the id line, the server gives the file a new one.
    const fresh = await content.writeDoc(env.ctx, claude, { path: "docs/ret1.md", text: "Body.\n" });
    expect(fresh.id).not.toBe(d.id);
  });

  test("a converted document deleted, then its single file made again with the ID, is refused; round 27 #4", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/ret2.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "ret2.md": d.rev } });
    const doc = await content.readDocument(env.ctx, ada, "docs/ret2/index.md");
    await verbs.deleteDocument(env.ctx, ada, { id: d.id!, bases: Object.fromEntries(["index.md", ...doc.pages.map((p: { file: string }) => p.file)].map((f) => [f, doc.rev])) });
    expect(code(await fails(content.writeDoc(env.ctx, claude, { path: "docs/ret2.md", text: d.stored })))).toBe("doc_id_retired");
  });

  test("Restore brings a retired ID back, and the document is writable again", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/ret3.md", text: "Body.\n" });
    const gone = await content.deleteDoc(env.ctx, ada, "docs/ret3.md", `r${d.rev}`);
    void gone;
    await content.restoreDoc(env.ctx, ada, { path: "docs/ret3.md", rev: `r${d.rev}` });
    const back = await content.readDoc(env.ctx, ada, "docs/ret3.md");
    expect(back.text).toBe(d.stored);
    const again = await content.writeDoc(env.ctx, ada, { path: "docs/ret3.md", text: d.stored.replace("Body.", "Again."), base_rev: `r${back.rev}` });
    expect(again.id).toBe(d.id);
  });

  test("a move in one commit never retires the ID", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/ret4.md", text: "Body.\n" });
    await content.writeBatch(env.ctx, claude, { files: { "docs/ret4.md": { text: null, base: `r${d.rev}` }, "docs/ret4-moved.md": { text: d.stored, base: null } } });
    expect((await env.ctx.sql`select 1 from doc_ids_retired where doc_id = ${d.id!}`).length).toBe(0);
    const m = await content.readDoc(env.ctx, ada, "docs/ret4-moved.md");
    await content.writeDoc(env.ctx, ada, { path: "docs/ret4-moved.md", text: m.text.replace("Body.", "Moved."), base_rev: `r${m.rev}` });
  });

  test("at startup, documents deleted before retirement existed are retired from the history", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/ret5.md", text: "Body.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/ret5.md", `r${d.rev}`);
    const repo = await content.workspace(env.ctx);
    await env.ctx.sql`delete from doc_ids_retired where repo = ${repo.name} and (doc_id = ${d.id!} or doc_id = '*history*')`;
    await repo.exclusive(() => content.retireDeleted(env.ctx, repo));
    expect(code(await fails(content.writeDoc(env.ctx, claude, { path: "docs/ret5.md", text: d.stored })))).toBe("doc_id_retired");
  });
});

describe("gate round 27", () => {
  test("#5: a save of a manifest whose folder moved into its parent answers target_moved to the moved manifest", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/up27/inner.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "inner.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const rev = `r${c.document.rev}`;
    const idx = (await repo.read("docs/up27/inner/index.md"))!;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/up27/inner/")) { files[p] = { text: null, base: rev }; files[p.replace("docs/up27/inner/", "docs/up27/")] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/up27/inner/index.md", text: idx.replace("pages:", "note: mine\npages:"), base_rev: rev, bind: { doc_id: d.id!, file: "index.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/up27/index.md"]);
  });
});

describe("gate round 28", () => {
  test("#2: a deleted document's ID carried by a page and given to it by unlisting it is refused", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r28x.md", text: "X.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/r28x.md", `r${x.rev}`);
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r28.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r28.md": d.rev } });
    const repo = await content.workspace(env.ctx);
    await content.writeDoc(env.ctx, ada, { path: "docs/r28/two.md", text: x.stored, base_rev: "HEAD" });
    const idx = (await repo.read("docs/r28/index.md"))!;
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/r28/index.md", text: idx.replace("  - file: two.md\n", ""), base_rev: "HEAD" }));
    expect(code(e)).toBe("doc_id_retired");
  });

  test("#3: a deleted document's ID is refused outside docs/ too, and only Restore clears it", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r28l.md", text: "X.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/r28l.md", `r${x.rev}`);
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "learnings/r28l.md", text: x.stored })))).toBe("doc_id_retired");
    expect((await env.ctx.sql`select 1 from doc_ids_retired where doc_id = ${x.id!}`).length).toBe(1);
  });

  test("#4 and gate round 29 #1: a deletion committed without its reindex (a crash) is retired at the next start, its stale row dropped", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r28c.md", text: "X.\n" });
    const repo = await content.workspace(env.ctx);
    // The commit without its committed hook (the reindex that records retirement): its index row is left stale.
    await repo.exclusive(() => repo.writeNow({ "docs/r28c.md": null }, { handle: "test", id: null }, "Delete without reindex", null, {}));
    // What startup does after its reindex of HEAD (gate 29 #1): rows for missing files go, their IDs retired.
    await repo.exclusive(async () => content.reconcileIndex(env.ctx, repo, await repo.head(), await repo.list("")));
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/r28c.md", text: x.stored })))).toBe("doc_id_retired");
  });

  test("#5: a folder moved into a parent whose index.md was deleted before: the manifest save follows the move (current lifetime)", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/p28/index.md", text: "Unrelated.\n" });
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/p28/inner.md", text: "Body.\n" });
    const c = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "inner.md": d.rev } }) as { document: { rev: number } };
    const repo = await content.workspace(env.ctx);
    const base = `r${c.document.rev}`;
    const idx = (await repo.read("docs/p28/inner/index.md"))!;
    await content.deleteDoc(env.ctx, ada, "docs/p28/index.md", base);
    const rev = `r${await repo.revOf(await repo.head())}`;
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await repo.list("docs/p28/inner/")) { files[p] = { text: null, base: rev }; files[p.replace("docs/p28/inner/", "docs/p28/")] = { text: (await repo.read(p))!, base: null }; }
    await content.writeBatch(env.ctx, claude, { files });
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/p28/inner/index.md", text: idx.replace("pages:", "note: mine\npages:"), base_rev: base, bind: { doc_id: d.id!, file: "index.md" } }));
    expect([code(e), extra(e)["moved_to"]?.["path"]]).toEqual(["target_moved", "docs/p28/index.md"]);
  });
});

describe("gate round 29", () => {
  test("#2: restoring a page to bytes that carry a deleted document's ID never clears that ID's retirement", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r29x.md", text: "X.\n" });
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r29.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r29.md": d.rev } });
    const carried = await content.writeDoc(env.ctx, ada, { path: "docs/r29/two.md", text: x.stored, base_rev: "HEAD" });
    await content.writeDoc(env.ctx, ada, { path: "docs/r29/two.md", text: "---\ntitle: Two\n---\nPlain.\n", base_rev: "HEAD" });
    await content.deleteDoc(env.ctx, ada, "docs/r29x.md", `r${x.rev}`);
    await content.restoreDoc(env.ctx, ada, { path: "docs/r29/two.md", rev: `r${carried.rev}` });
    expect(code(await fails(content.writeDoc(env.ctx, claude, { path: "docs/r29-other.md", text: x.stored })))).toBe("doc_id_retired");
  });

  test("#3 and #4: a document listed as a page is retired; unlisting it again is refused, restoring the manifest brings it back", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r29m.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r29m.md": d.rev } });
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r29m/x.md", text: "---\ntitle: X\n---\nX.\n" });
    // Its YAML broken since: the projection keeps its ID (the effective one).
    await content.writeDoc(env.ctx, ada, { path: "docs/r29m/x.md", text: x.stored.replace("title: X", "title: [broken"), base_rev: `r${x.rev}` });
    const repo = await content.workspace(env.ctx);
    const before = await content.readDocument(env.ctx, ada, "docs/r29m/index.md");
    const idx = (await repo.read("docs/r29m/index.md"))!;
    await content.writeDoc(env.ctx, ada, { path: "docs/r29m/index.md", text: idx.replace("pages:\n", "pages:\n  - file: x.md\n"), base_rev: "HEAD" });
    const listed = (await repo.read("docs/r29m/index.md"))!;
    // Unlisting by an ordinary write would give the page its retired ID back (its effective one, YAML broken).
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/r29m/index.md", text: listed.replace("  - file: x.md\n", ""), base_rev: "HEAD" })))).toBe("doc_id_retired");
    // Restoring the manifest from before it listed x.md brings the document, and its ID, back.
    const now = await content.readDocument(env.ctx, ada, "docs/r29m/index.md");
    await verbs.restoreFile(env.ctx, ada, { id: d.id!, file: "index.md", rev: `r${before.rev}`, bases: { "index.md": now.rev } });
    const back = await content.readDoc(env.ctx, ada, "docs/r29m/x.md");
    await content.writeDoc(env.ctx, ada, { path: "docs/r29m/x.md", text: "---\ntitle: Fixed\n---\nX.\n", base_rev: `r${back.rev}` });
    expect(x.rev).toBeGreaterThan(0);
  });
});

describe("gate round 30", () => {
  const cli = async (fn: (mue: (...args: string[]) => Promise<{ out: string; err: string; exit: number }>) => Promise<void>) => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try { await fn(mue); } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  };

  test("#7: doc-meta --title and doc-page rename from a stale --base refuse title_changed, the other writer's title kept", async () => {
    await cli(async (mue) => {
      const d = await content.writeDoc(env.ctx, ada, { path: "docs/r30t.md", text: "---\ntitle: First\n---\nBody.\n" });
      await verbs.setMeta(env.ctx, claude, { id: d.id!, title: "Theirs" });
      const m = await mue("doc-meta", d.id!, "--title", "Mine", "--base", `r${d.rev}`);
      expect([m.exit !== 0, m.err.includes("title_changed")]).toEqual([true, true]);
      expect((await content.readDoc(env.ctx, ada, "docs/r30t.md")).title).toBe("Theirs");
      await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r30t.md": (await content.readDoc(env.ctx, ada, "docs/r30t.md")).rev } });
      const at = await content.readDocument(env.ctx, ada, "docs/r30t");
      await verbs.changePages(env.ctx, claude, { id: d.id!, change: { op: "rename", file: "two.md", title: "Their two" } });
      const r = await mue("doc-page", d.id!, "rename", "two.md", "--title", "My two", "--base", `r${at.rev}`);
      expect([r.exit !== 0, r.err.includes("title_changed")]).toEqual([true, true]);
      expect((await content.readDoc(env.ctx, ada, "docs/r30t/two.md")).title).toBe("Their two");
      // With the base it read now, each goes through.
      const now = await content.readDocument(env.ctx, ada, "docs/r30t");
      expect((await mue("doc-page", d.id!, "rename", "two.md", "--title", "My two", "--base", `r${now.rev}`)).exit).toBe(0);
    });
  });

  test("#11: a past revision of the page tree is read by path; by ID it is refused, never answered with HEAD", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r30r.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r30r.md": d.rev } });
    const before = await content.readDocument(env.ctx, ada, "docs/r30r");
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Three" } });
    const byPath = await http("GET", `/v1/docs/document?path=docs/r30r&rev=r${before.rev}`);
    expect(byPath.json["pages"].map((p: { file: string }) => p.file)).toEqual(["r30r.md", "two.md"]);
    const byId = await http("GET", `/v1/docs/document?id=${d.id}&rev=r${before.rev}`);
    expect([byId.status, byId.json["code"]]).toEqual([422, "rev_needs_path"]);
  });
  test("#1: Add page where a file holds the folder's name is refused, and a write that fails while staging leaves nothing staged", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r30col.md", text: "Original.\n" });
    await raw({ "docs/r30col": "An extensionless file.\n" });
    const e = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r30col.md": d.rev } }));
    expect(code(e)).toBe("folder_exists");
    // Any write failing mid-staging (here: a folder where a file is) puts the index and the files back.
    const r = await repo();
    expect(await fails(r.write({ "docs/r30col.md": null, "docs/r30col/x.md": "X.\n" }, { handle: "ada", id: null }, "Fails while staging"))).not.toBeNull();
    await content.writeDoc(env.ctx, ada, { path: "docs/r30-unrelated.md", text: "Unrelated.\n" });
    expect([await r.read("docs/r30col.md"), await r.read("docs/r30col")]).toEqual([d.stored, "An extensionless file.\n"]);
  });

  test("#3: a deletion whose reindex fails before it retires the ID leaves the row: the next start retires it", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r30crash.md", text: "X.\n" });
    await env.sql.unsafe(`create or replace function r30_fail() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await env.sql.unsafe(`create trigger r30_fail before insert on doc_ids_retired for each row when (new.doc_id = '${x.id}') execute function r30_fail()`);
    try {
      expect(await fails(content.deleteDoc(env.ctx, ada, "docs/r30crash.md", `r${x.rev}`))).not.toBeNull();
    } finally {
      await env.sql.unsafe(`drop trigger r30_fail on doc_ids_retired`);
    }
    const ctx = await restart();
    expect(code(await fails(content.writeDoc(ctx, ada, { path: "docs/r30crash.md", text: x.stored })))).toBe("doc_id_retired");
  }, 60_000);

  test("#9: a Restore whose reindex fails before it clears retirement is writable after the next start", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r30rest.md", text: "X.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/r30rest.md", `r${x.rev}`);
    await env.sql.unsafe(`create or replace function r30_fail() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await env.sql.unsafe(`create trigger r30_fail before delete on doc_ids_retired for each row when (old.doc_id = '${x.id}') execute function r30_fail()`);
    try {
      expect(await fails(content.restoreDoc(env.ctx, ada, { path: "docs/r30rest.md", rev: `r${x.rev}` }))).not.toBeNull();
    } finally {
      await env.sql.unsafe(`drop trigger r30_fail on doc_ids_retired`);
    }
    const ctx = await restart();
    const back = await content.readDoc(ctx, ada, "docs/r30rest.md");
    expect(back.text).toBe(x.stored);
    const w = await content.writeDoc(ctx, ada, { path: "docs/r30rest.md", text: x.stored.replace("X.", "X, edited."), base_rev: `r${back.rev}` });
    expect(w.stored).toContain("X, edited.");
  }, 60_000);

  test("#4: a document whose file name git would quote keeps its ID across a restart", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: 'docs/Notes "draft" é.md', text: "Body.\n" });
    const ctx = await restart();
    expect((await verbs.readDocumentById(ctx, ada, d.id!)).path).toBe('docs/Notes "draft" é.md');
    const w = await content.writeDoc(ctx, ada, { path: 'docs/Notes "draft" é.md', text: d.stored.replace("Body.", "Body, edited."), base_rev: `r${d.rev}` });
    expect(w.stored).toContain("Body, edited.");
  }, 60_000);
  test("#6: a create's header tags are added to, and removed from, the tags its body's front matter has", async () => {
    const c = await verbs.createDocument(env.ctx, ada, { create_key: "new:r30-6", title: "R30 tags", body: "---\ntags: [research, old]\n---\nBody.\n", tags: ["review"], remove_tags: ["old"] });
    expect((await content.readDoc(env.ctx, ada, c.path)).tags).toEqual(["research", "review"]);
  });

  test("#2: a save refused because its document is gone says the revision it was resolved at", async () => {
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r30gone.md", text: "X.\n" });
    await content.deleteDoc(env.ctx, ada, "docs/r30gone.md", `r${x.rev}`);
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "docs/r30gone.md", text: x.stored, base_rev: `r${x.rev}`, bind: { doc_id: x.id!, file: "r30gone.md" } }));
    expect([code(e), extra(e)["document_deleted"], extra(e)["at_rev"]]).toEqual(["page_deleted", true, await (await repo()).revOf(await head())]);
  });
});

describe("gate round 31", () => {
  const failOn = async (table: string, op: "insert" | "delete", when: string) => {
    await env.sql.unsafe(`create or replace function r31_fail() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await env.sql.unsafe(`create trigger r31_fail before ${op} on ${table} for each row when (${when}) execute function r31_fail()`);
    return () => env.sql.unsafe(`drop trigger r31_fail on ${table}`);
  };

  test("#1 and #5: a create never takes a path a manifest lists (even a missing page) or a folder named like the file", async () => {
    const r = await repo();
    const had = await r.read("docs/index.md");
    await raw({ "docs/index.md": fm("id: doc_r31root\ntitle: Root\npages:\n  - file: r31-meeting.md"), "docs/r31-report.md/notes.md": "Notes.\n" });
    try {
      const m = await verbs.createDocument(env.ctx, ada, { create_key: "new:r31-1", title: "R31 meeting", body: "Mine.\n" });
      expect(m.path).toBe("docs/r31-meeting-2.md");
      expect((await verbs.readDocumentById(env.ctx, ada, m.id!)).path).toBe(m.path);
      expect(await r.read("docs/r31-meeting.md")).toBeNull();
      const rep = await verbs.createDocument(env.ctx, ada, { create_key: "new:r31-5", title: "R31 report", body: "Mine.\n" });
      expect(rep.path).toBe("docs/r31-report-2.md");
      expect((await content.readDoc(env.ctx, ada, rep.path)).text).toContain("Mine.");
    } finally {
      await raw({ "docs/index.md": had });
    }
  });

  test("#2: a reindex that fails on a running server catches up before the next operation: the create resolves by ID, the deleted ID stays retired", async () => {
    const drop = await failOn("doc_index", "insert", "new.path = 'docs/r31-made.md'");
    let made: { id: string | null } | null = null;
    try {
      expect(await fails(verbs.createDocument(env.ctx, ada, { create_key: "new:r31-2", title: "R31 made", body: "Body.\n" }))).not.toBeNull();
    } finally { await drop(); }
    made = await verbs.createDocument(env.ctx, ada, { create_key: "new:r31-2", title: "R31 made", body: "Body.\n" });
    expect((await verbs.readDocumentById(env.ctx, ada, made.id!)).path).toBe("docs/r31-made.md");
    const x = await content.writeDoc(env.ctx, ada, { path: "docs/r31gone.md", text: "X.\n" });
    const drop2 = await failOn("doc_ids_retired", "insert", `new.doc_id = '${x.id}'`);
    try {
      expect(await fails(content.deleteDoc(env.ctx, ada, "docs/r31gone.md", `r${x.rev}`))).not.toBeNull();
    } finally { await drop2(); }
    expect(code(await fails(content.writeDoc(env.ctx, ada, { path: "docs/r31gone.md", text: x.stored })))).toBe("doc_id_retired");
  }, 60_000);

  test("#6 (comments: rewritten for option B, rule 6): Add page keeps another writer's custom field; with a comment it is refused", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r31ann.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Meeting" }, bases: { "r31ann.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r31ann/index.md"))!;
    const fielded = idx.replace("  - file: meeting.md", "  - file: meeting.md\n    reviewer_note: check dates");
    await content.writeDoc(env.ctx, claude, { path: "docs/r31ann/index.md", text: fielded, base_rev: "HEAD" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Appendix" } });
    const after = (await r.read("docs/r31ann/index.md"))!;
    expect(after).toContain("- file: meeting.md\n    reviewer_note: check dates");
    expect(after).toContain("- file: appendix.md");
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "move", file: "meeting.md", after: "appendix.md" } });
    expect((await r.read("docs/r31ann/index.md"))!).toContain("- file: meeting.md\n    reviewer_note: check dates");
    const commented = (await r.read("docs/r31ann/index.md"))!.replace("  - file: meeting.md", "  - file: meeting.md # keep this");
    await content.writeDoc(env.ctx, claude, { path: "docs/r31ann/index.md", text: commented, base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Later" } })))).toBe("front_matter_annotated");
    expect(await r.read("docs/r31ann/index.md")).toBe(commented);
  });

  test("#10: a document's history by its folder lists the files each commit touched, as by its index.md", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r31travel.md", text: "Trip.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Venues" }, bases: { "r31travel.md": d.rev } });
    const byFolder = await content.documentLog(env.ctx, ada, "docs/r31travel");
    const byIndex = await content.documentLog(env.ctx, ada, "docs/r31travel/index.md");
    expect(byFolder).toEqual(byIndex);
    expect(byFolder[0]!.paths.sort()).toEqual(["docs/r31travel/index.md", "docs/r31travel/r31travel.md", "docs/r31travel/venues.md"]);
  });

  test("#11: a commit git refuses leaves nothing staged for the next writer's commit", async () => {
    await repo();
    const hook = `${env.ctx.dataDir}/repos/workspace/.git/hooks/pre-commit`;
    await Bun.write(hook, "#!/bin/sh\nexit 1\n");
    await Bun.$`chmod +x ${hook}`;
    try {
      expect(await fails(content.writeDoc(env.ctx, ada, { path: "docs/r31-refused.md", text: "Refused.\n" }))).not.toBeNull();
    } finally { rmSync(hook); }
    await content.writeDoc(env.ctx, ada, { path: "docs/r31-next.md", text: "Next.\n" });
    expect(await (await repo()).read("docs/r31-refused.md")).toBeNull();
  });
});

describe("gate round 32", () => {
  test("#1: Delete page refuses when only the manifest moved since its base: the file at the new path is another document's", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r32old.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "P" }, bases: { "r32old.md": d.rev } });
    const other = await content.writeDoc(env.ctx, claude, { path: "docs/r32new/p.md", text: "Another document.\n" });
    const at = await content.readDocument(env.ctx, ada, "docs/r32old");
    const r = await repo();
    const idx = (await r.read("docs/r32old/index.md"))!;
    const now = `r${await r.revOf(await r.head())}`;
    await content.writeBatch(env.ctx, claude, { files: { "docs/r32old/index.md": { text: null, base: now }, "docs/r32new/index.md": { text: idx, base: null } } });
    expect((await verbs.readDocumentById(env.ctx, ada, d.id!)).path).toBe("docs/r32new/index.md");
    const e = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "p.md" }, bases: { "p.md": at.rev } }));
    expect(e).not.toBeNull();
    // Both files survive: the other document's, and the page (a document of its own now, the batch unlisted it).
    expect(await r.read("docs/r32new/p.md")).toBe(other.stored);
    expect(await r.read("docs/r32old/p.md")).toContain("title: P");
  });

  test("#7 (rewritten for option B, rule 1): a page op on a page list with a YAML alias is refused (front_matter_annotated since rule 6), the manifest untouched", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r32alias.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Q" }, bases: { "r32alias.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r32alias/index.md"))!;
    const aliased = idx.replace("title: r32alias\n", "title: r32alias\nname: &page q.md\n").replace("  - file: q.md", "  - file: *page\n    owner: Maya # handwritten");
    await content.writeDoc(env.ctx, claude, { path: "docs/r32alias/index.md", text: aliased, base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Other" } })))).toBe("front_matter_annotated");
    expect((await r.read("docs/r32alias/index.md"))!).toBe(aliased);
  });

  test("#8: a create committed without its revision label is labelled before the next operation: receipt and read agree", async () => {
    await env.sql.unsafe(`create or replace function r32_fail() returns trigger language plpgsql as $$ begin raise exception 'injected'; end $$`);
    await env.sql.unsafe(`create trigger r32_fail before insert on repo_revisions for each row when (new.message like 'Create docs/r32-made%') execute function r32_fail()`);
    try {
      expect(await fails(verbs.createDocument(env.ctx, ada, { create_key: "new:r32-8", title: "R32 made", body: "Body.\n" }))).not.toBeNull();
    } finally {
      await env.sql.unsafe(`drop trigger r32_fail on repo_revisions`);
    }
    const got = await http("GET", "/v1/docs/receipt?write_id=new:r32-8");
    expect(got.json["rev"]).toBeGreaterThan(0);
    expect((await verbs.readDocumentById(env.ctx, ada, got.json["id"])).rev).toBe(got.json["rev"]);
  }, 60_000);

  test("#12: a save of an untitled manifest answers the title a read shows (the folder's name)", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r32road.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Two" }, bases: { "r32road.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r32road/index.md"))!.replace("title: r32road\n", "");
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/r32road/index.md", text: idx.replace("pages:", "note: x\npages:"), base_rev: "HEAD" });
    expect([w.parsed.title, (await content.readDocument(env.ctx, ada, "docs/r32road")).title]).toEqual(["r32road", "r32road"]);
  });

  test("#15: Add page never takes a name a folder holds (log.md/notes.md takes log.md)", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r32log.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "First" }, bases: { "r32log.md": d.rev } });
    await raw({ "docs/r32log/log.md/notes.md": "Notes.\n" });
    const a = await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Log" } }) as { file: string };
    expect(a.file).toBe("log-2.md");
    expect(await (await repo()).read("docs/r32log/log.md/notes.md")).toBe("Notes.\n");
  });

  test("#16 (pre-existing): mue sync diff never touches a file in the checkout", async () => {
    const { sync } = await import("../src/cli/sync.ts");
    const { Client } = await import("../src/cli/client.ts");
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    try {
      await content.writeDoc(env.ctx, ada, { path: "docs/r32sync.md", text: "B.\n" });
      const c = new Client(server.url.href.replace(/\/$/, ""), await createSession(env.ctx, ada.memberId, "cli"));
      await sync(c, { sub: "checkout", dir, prefix: "docs/r32sync.md" });
      await Bun.write(`${dir}/.mue-sync.json.base`, "Mine.\n");
      await Bun.write(`${dir}/docs/r32sync.md`, "Changed.\n");
      const r = await sync(c, { sub: "diff", dir, path: "docs/r32sync.md" });
      expect(r.text).toContain("+Changed.");
      expect(await Bun.file(`${dir}/.mue-sync.json.base`).text()).toBe("Mine.\n");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gate round 33", () => {
  test("#1: a page rename from before only the manifest moved is refused: the same name there is another file", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r33old.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "P" }, bases: { "r33old.md": d.rev } });
    const other = await content.writeDoc(env.ctx, claude, { path: "docs/r33new/p.md", text: "---\ntitle: Independently authored\n---\nAnother.\n" });
    const at = await content.readDocument(env.ctx, ada, "docs/r33old");
    const r = await repo();
    const idx = (await r.read("docs/r33old/index.md"))!;
    const now = `r${await r.revOf(await r.head())}`;
    await content.writeBatch(env.ctx, claude, { files: { "docs/r33old/index.md": { text: null, base: now }, "docs/r33new/index.md": { text: idx, base: null } } });
    // A refusal that names no text of the page (gate 34 #8: never a stale_base carrying the manifest).
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, base_rev: `r${at.rev}`, change: { op: "rename", file: "p.md", title: "My new name" } })))).toBe("document_moved");
    expect(await r.read("docs/r33new/p.md")).toBe(other.stored);
  });

  test("#3: a body saved from before another writer dropped the closing line break merges onto its own line, the metadata kept", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r33nl.md", text: "---\ntitle: Kept\n---\n" });
    await content.writeDoc(env.ctx, claude, { path: "docs/r33nl.md", text: d.stored.replace(/\n$/, ""), base_rev: `r${d.rev}` });
    const w = await content.writeDoc(env.ctx, ada, { path: "docs/r33nl.md", text: `${d.stored}Hello\n`, base_rev: `r${d.rev}` });
    expect(w.parsed.title).toBe("Kept");
    expect(w.stored).toBe(`${d.stored}Hello\n`);
  });

  test("#5 (rewritten for option B, rule 1): Add page on a page list written with an anchor and alias (`- *e # comment`) is refused (front_matter_annotated since rule 6)", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r33ali.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "One" }, bases: { "r33ali.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r33ali/index.md"))!;
    const aliased = idx.replace("pages:\n", "entry: &e {file: one.md, owner: Maya}\npages:\n").replace("  - file: one.md", "  - *e # Preserve publication approval");
    await content.writeDoc(env.ctx, claude, { path: "docs/r33ali/index.md", text: aliased, base_rev: "HEAD" });
    expect((await content.readDocument(env.ctx, ada, "docs/r33ali")).pages.map((p: { file: string }) => p.file)).toContain("one.md");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Other" } })))).toBe("front_matter_annotated");
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "move", file: "one.md", after: "r33ali.md" } })))).toBe("front_matter_annotated");
    expect((await r.read("docs/r33ali/index.md"))!).toBe(aliased);
  });
});

describe("option B (after gate round 34) and gate round 34", () => {
  test("rule 1: pagesAliased sees an anchor or alias anywhere in the front matter; a rename is still allowed", async () => {
    const { frontAnnotated: pagesAliased } = await import("../src/domain/doc-pages.ts");
    expect(pagesAliased(fm("title: T\npages:\n  - file: a.md"))).toBe(false);
    // Anywhere in the front matter (gate 35 #4: an alias can name the pages key itself).
    expect(pagesAliased(fm("title: &t T\nnote: *t\npages:\n  - file: a.md"))).toBe(true);
    expect(pagesAliased(fm("key: &p pages\n*p :\n  - file: a.md"))).toBe(true);
    expect(pagesAliased(fm("name: &p a.md\npages:\n  - file: *p"))).toBe(true);
    expect(pagesAliased(fm("pages: &list\n  - file: a.md\nagain: *list"))).toBe(true);
    expect(pagesAliased(fm("pages:\n  - &e {file: a.md}\nother: *e"))).toBe(true);
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/opb1.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "A" }, bases: { "opb1.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/opb1/index.md"))!;
    await content.writeDoc(env.ctx, claude, { path: "docs/opb1/index.md", text: idx.replace("  - file: a.md", "  - &e {file: a.md}\nkeep: *e"), base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "delete", file: "a.md" }, bases: { "a.md": (await content.readDocument(env.ctx, ada, "docs/opb1")).rev } })))).toBe("front_matter_annotated");
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "rename", file: "a.md", title: "Renamed" } });
    expect((await r.read("docs/opb1/a.md"))!).toContain("title: Renamed");
  });

  test("rule 2 and gate round 34 #7: Add page under a parent from before only the manifest moved is refused document_moved, nothing written", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r34old.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Page" }, bases: { "r34old.md": d.rev } });
    await content.writeDoc(env.ctx, claude, { path: "docs/r34new/page.md", text: "---\ntitle: Independently authored\n---\nOther.\n" });
    const at = await content.readDocument(env.ctx, ada, "docs/r34old");
    const r = await repo();
    const idx = (await r.read("docs/r34old/index.md"))!;
    const now = `r${await r.revOf(await r.head())}`;
    await content.writeBatch(env.ctx, claude, { files: { "docs/r34old/index.md": { text: null, base: now }, "docs/r34new/index.md": { text: idx, base: null } } });
    const e = await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Child", parent: "page.md" }, seen: { "index.md": at.rev, "page.md": at.rev } }));
    expect(code(e)).toBe("document_moved");
    expect(await r.read("docs/r34new/page/child.md")).toBeNull();
  });

  test("gate round 34 #1: a tag write that changes nothing names no prior revision", async () => {
    const d0 = await content.writeDoc(env.ctx, ada, { path: "docs/r34noop.md", text: "Body.\n" });
    await verbs.setMeta(env.ctx, ada, { id: d0.id!, add_tags: ["garden"] });
    const d = await content.readDoc(env.ctx, ada, "docs/r34noop.md");
    const m = await verbs.setMeta(env.ctx, ada, { id: d0.id!, add_tags: ["garden"], write_id: "w-r34-noop" }) as { prior?: number | null; rev: number };
    expect([m.rev, m.prior ?? null]).toEqual([d.rev, null]);
    const n = await verbs.setMeta(env.ctx, ada, { id: d0.id!, add_tags: ["other"], write_id: "w-r34-real" }) as { prior?: number | null };
    expect(n.prior).toBe(d.rev);
  });
});

describe("gate round 35", () => {
  test("#2: an ID two files hold outside docs/ is read by path with no ID (read-only), so no save is bound to the other", async () => {
    const w = await content.writeDoc(env.ctx, ada, { path: "notes/r35a/log.md", text: "A.\n" });
    await raw({ "notes/r35b/log.md": w.stored.replace("A.", "B.") });
    await restart();
    const b = await content.readDocument(env.ctx, ada, "notes/r35b/log.md");
    expect(b.id).toBeNull();
    expect((await content.readDocument(env.ctx, ada, "notes/r35a/log.md")).id).toBeNull();
  }, 60_000);

  test("#4 and #5: an alias as the pages key is refused (front_matter_annotated since rule 6); an annotated empty pages list on an untouched entry stays", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r35p.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "A" }, bases: { "r35p.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r35p/index.md"))!;
    // An empty subpage list on an untouched entry stays (#5); with a comment, rule 6 refuses the op instead.
    const annotated = idx.replace("  - file: a.md", "  - file: a.md\n    pages: []");
    await content.writeDoc(env.ctx, claude, { path: "docs/r35p/index.md", text: annotated, base_rev: "HEAD" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "B" } });
    expect((await r.read("docs/r35p/index.md"))!).toContain("    pages: []");
    const now = (await r.read("docs/r35p/index.md"))!;
    const keyed = now.replace("pages:\n", "key: &p pages\n*p :\n");
    await content.writeDoc(env.ctx, claude, { path: "docs/r35p/index.md", text: keyed, base_rev: "HEAD" });
    const head0 = await r.head();
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "C" } })))).toBe("front_matter_annotated");
    expect([await r.head(), await r.read("docs/r35p/index.md")]).toEqual([head0, keyed]);
  });

  test("#6: a commit SHA as the base counts as its revision: a rename from before only the manifest moved is refused document_moved", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r35old.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Page" }, bases: { "r35old.md": d.rev } });
    const other = await content.writeDoc(env.ctx, claude, { path: "docs/r35new/page.md", text: "---\ntitle: Independent\n---\nOther.\n" });
    const r = await repo();
    const sha = await r.head();
    const idx = (await r.read("docs/r35old/index.md"))!;
    await content.writeBatch(env.ctx, claude, { files: { "docs/r35old/index.md": { text: null, base: `r${await r.revOf(sha)}` }, "docs/r35new/index.md": { text: idx, base: null } } });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, base_rev: sha, change: { op: "rename", file: "page.md", title: "Mine" } })))).toBe("document_moved");
    expect(await r.read("docs/r35new/page.md")).toBe(other.stored);
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, base_rev: "deadbeef", change: { op: "rename", file: "page.md", title: "Mine" } })))).toBe("base_unknown");
  });

  test("#7: the CLI's Add page names the revision it read: from before only the manifest moved it is refused, nothing written", async () => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      const d = await content.writeDoc(env.ctx, ada, { path: "docs/r35cli.md", text: "Body.\n" });
      await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Page" }, bases: { "r35cli.md": d.rev } });
      await content.writeDoc(env.ctx, claude, { path: "docs/r35cli2/page.md", text: "---\ntitle: Independent\n---\nOther.\n" });
      const at = await content.readDocument(env.ctx, ada, "docs/r35cli");
      const r = await repo();
      const idx = (await r.read("docs/r35cli/index.md"))!;
      await content.writeBatch(env.ctx, claude, { files: { "docs/r35cli/index.md": { text: null, base: `r${await r.revOf(await r.head())}` }, "docs/r35cli2/index.md": { text: idx, base: null } } });
      const out = await mue("doc-page", d.id!, "add", "--title", "Child", "--parent", "page.md", "--base", `r${at.rev}`);
      expect([out.exit !== 0, out.err.includes("document_moved")]).toEqual([true, true]);
      expect(await r.read("docs/r35cli2/page/child.md")).toBeNull();
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("gate round 36", () => {
  const cli = async (fn: (mue: (...args: string[]) => Promise<{ out: string; err: string; exit: number }>) => Promise<void>) => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try { await fn(mue); } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  };

  test("#5 (rewritten for option B, rule 6): a tag change on front matter with a comment is refused, the file untouched", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r36tags.md", text: "---\ntitle: T\ntags:\n  - alpha # keep approval ticket 127\n---\nBody.\n" });
    expect(code(await fails(verbs.setMeta(env.ctx, ada, { id: d.id!, add_tags: ["beta"] })))).toBe("front_matter_annotated");
    expect((await content.readDoc(env.ctx, ada, "docs/r36tags.md")).text).toBe(d.stored);
  });

  test("#6 (rewritten for option B, rule 6): Add page keeps an untouched entry's `pages: null`; with a comment it is refused", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r36null.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "A" }, bases: { "r36null.md": d.rev } });
    const r = await repo();
    const idx = (await r.read("docs/r36null/index.md"))!;
    await content.writeDoc(env.ctx, claude, { path: "docs/r36null/index.md", text: idx.replace("  - file: a.md", "  - file: a.md\n    pages: null"), base_rev: "HEAD" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "B" } });
    expect((await r.read("docs/r36null/index.md"))!).toContain("    pages: null");
    const commented = (await r.read("docs/r36null/index.md"))!.replace("    pages: null", "    pages: null # approved leaf");
    await content.writeDoc(env.ctx, claude, { path: "docs/r36null/index.md", text: commented, base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "C", parent: "a.md" } })))).toBe("front_matter_annotated");
  });

  test("#7 and #9: the CLI's Add page sends its --base as given (a SHA too) and for the parent: a moved manifest or a replaced parent is refused", async () => {
    await cli(async (mue) => {
      const d = await content.writeDoc(env.ctx, ada, { path: "docs/r36cli.md", text: "Body.\n" });
      await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Page" }, bases: { "r36cli.md": d.rev } });
      await content.writeDoc(env.ctx, claude, { path: "docs/r36cli2/page.md", text: "---\ntitle: Independent\n---\nOther.\n" });
      const r = await repo();
      const sha = await r.head();
      const idx = (await r.read("docs/r36cli/index.md"))!;
      await content.writeBatch(env.ctx, claude, { files: { "docs/r36cli/index.md": { text: null, base: `r${await r.revOf(sha)}` }, "docs/r36cli2/index.md": { text: idx, base: null } } });
      const moved = await mue("doc-page", d.id!, "add", "--title", "Child", "--parent", "page.md", "--base", sha);
      expect([moved.exit !== 0, moved.err.includes("document_moved")]).toEqual([true, true]);
      expect(await r.read("docs/r36cli2/page/child.md")).toBeNull();
      // A parent deleted and made again since the base: anchor_gone.
      const e = await content.writeDoc(env.ctx, ada, { path: "docs/r36par.md", text: "Body.\n" });
      await verbs.changePages(env.ctx, ada, { id: e.id!, change: { op: "add", title: "Page" }, bases: { "r36par.md": e.rev } });
      const at = await content.readDocument(env.ctx, ada, "docs/r36par");
      await verbs.changePages(env.ctx, claude, { id: e.id!, change: { op: "delete", file: "page.md" }, bases: { "page.md": at.rev } });
      await verbs.changePages(env.ctx, claude, { id: e.id!, change: { op: "add", title: "Page" } });
      const replaced = await mue("doc-page", e.id!, "add", "--title", "Child", "--parent", "page.md", "--base", `r${at.rev}`);
      expect([replaced.exit !== 0, replaced.err.includes("anchor_gone")]).toEqual([true, true]);
      expect(await r.read("docs/r36par/page/child.md")).toBeNull();
    });
  });
});

describe("rule 6 (after gate round 37) and gate round 37", () => {
  const cli = async (fn: (mue: (...args: string[]) => Promise<{ out: string; err: string; exit: number }>) => Promise<void>) => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try { await fn(mue); } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
  };

  test("rule 6 and #4, #5, #7, #10: tag and page changes on front matter with comments, anchors or aliases are refused, nothing written", async () => {
    const r = await repo();
    const cases = [
      "---\ntitle: A\ntags: [&blue blue]\ncopy: *blue\n---\nA.\n",
      "---\ntitle: B\ntags: [] # curator note\n---\nB.\n",
      "---\ntitle: C\ndefault: &blue blue\ntags: [*blue]\n---\nC.\n",
    ];
    for (const [i, text] of cases.entries()) {
      const d = await content.writeDoc(env.ctx, ada, { path: `docs/r37ann${i}.md`, text });
      const head0 = await r.head();
      expect(code(await fails(verbs.setMeta(env.ctx, ada, { id: d.id!, ...(i === 1 ? { add_tags: ["blue"] } : { remove_tags: ["blue"] }) })))).toBe("front_matter_annotated");
      expect([await r.head(), await r.read(`docs/r37ann${i}.md`)]).toEqual([head0, d.stored]);
    }
    const p = await content.writeDoc(env.ctx, ada, { path: "docs/r37kid.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: p.id!, change: { op: "add", title: "A" }, bases: { "r37kid.md": p.rev } });
    const idx = (await r.read("docs/r37kid/index.md"))!.replace("  - file: a.md", "  - file: a.md\n    pages: null # keep reviews here");
    await content.writeDoc(env.ctx, claude, { path: "docs/r37kid/index.md", text: idx, base_rev: "HEAD" });
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: p.id!, change: { op: "add", title: "Child", parent: "a.md" } })))).toBe("front_matter_annotated");
    expect(await r.read("docs/r37kid/index.md")).toBe(idx);
  });

  test("#6: a create whose Raw front matter has a comment and header tags is refused front_matter_annotated", async () => {
    const e = await fails(verbs.createDocument(env.ctx, ada, { create_key: "new:r37-6", title: "R37 notes", body: "---\ntags:\n  - alpha # author note\n---\nBody.\n", tags: ["beta"] }));
    expect(code(e)).toBe("front_matter_annotated");
    // Without header metadata it is made, byte for byte but for its ID.
    const c = await verbs.createDocument(env.ctx, ada, { create_key: "new:r37-6b", body: "---\ntags:\n  - alpha # author note\n---\nBody.\n" });
    expect(c.stored).toContain("- alpha # author note");
  });

  test("#12: an unknown numeric base is refused base_unknown, nothing written", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r37num.md", text: "Body.\n" });
    await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "A" }, bases: { "r37num.md": d.rev } });
    const r = await repo();
    const head0 = await r.head();
    expect(code(await fails(verbs.changePages(env.ctx, ada, { id: d.id!, base_rev: "r987654", change: { op: "add", title: "B" } })))).toBe("base_unknown");
    expect(await r.head()).toBe(head0);
  });

  test("#8 and #11: the CLI's move sends its base (a moved manifest is refused), and a SHA base works for title and rename", async () => {
    await cli(async (mue) => {
      const d = await content.writeDoc(env.ctx, ada, { path: "docs/r37mv.md", text: "Body.\n" });
      await verbs.changePages(env.ctx, ada, { id: d.id!, change: { op: "add", title: "Page" }, bases: { "r37mv.md": d.rev } });
      const at = await content.readDocument(env.ctx, ada, "docs/r37mv");
      const r = await repo();
      const idx = (await r.read("docs/r37mv/index.md"))!;
      await content.writeBatch(env.ctx, claude, { files: { "docs/r37mv/index.md": { text: null, base: `r${await r.revOf(await r.head())}` }, "docs/r37mv2/index.md": { text: idx, base: null }, "docs/r37mv2/page.md": { text: "---\ntitle: Other\n---\nO.\n", base: null }, "docs/r37mv2/r37mv.md": { text: "---\ntitle: Other too\n---\nO.\n", base: null } } });
      const before = await r.read("docs/r37mv2/index.md");
      const mv = await mue("doc-page", d.id!, "move", "page.md", "--before", "r37mv.md", "--base", `r${at.rev}`);
      expect([mv.exit !== 0, mv.err.includes("document_moved")]).toEqual([true, true]);
      expect(await r.read("docs/r37mv2/index.md")).toBe(before);
      // A SHA of now: both commands go through.
      const t = await content.writeDoc(env.ctx, ada, { path: "docs/r37sha.md", text: "---\ntitle: T\n---\nB.\n" });
      await verbs.changePages(env.ctx, ada, { id: t.id!, change: { op: "add", title: "Kid" }, bases: { "r37sha.md": t.rev } });
      const sha = await r.head();
      expect((await mue("doc-meta", t.id!, "--title", "Retitled", "--base", sha)).exit).toBe(0);
      const sha2 = await r.head();
      expect((await mue("doc-page", t.id!, "rename", "kid.md", "--title", "Renamed kid", "--base", sha2)).exit).toBe(0);
      expect((await content.readDoc(env.ctx, ada, "docs/r37sha/kid.md")).title).toBe("Renamed kid");
    });
  });
});

describe("gate round 38", () => {
  test("#4, #5, #10 (rule 6): front matter YAML would not write back exactly, or tags that are not a list of plain values, refuse title and tag changes", async () => {
    const r = await repo();
    for (const [i, text, change] of [
      [0, "---\ntitle: T\nrecord: 9007199254740993\n---\nA.\n", { title: "New" }],
      [1, "---\ntitle: T\ntags: legacy\n---\nB.\n", { add_tags: ["urgent"] }],
      [2, "---\ntitle: T\ntags: [{label: release}]\n---\nC.\n", { remove_tags: ["[object Object]"] }],
      [3, "---\ntitle: T\ntags:\n- a\n---\nD.\n", { add_tags: ["b"] }],
    ] as [number, string, { title?: string; add_tags?: string[]; remove_tags?: string[] }][]) {
      const d = await content.writeDoc(env.ctx, ada, { path: `docs/r38x${i}.md`, text });
      const head0 = await r.head();
      expect([i, code(await fails(verbs.setMeta(env.ctx, ada, { id: d.id!, ...change })))]).toEqual([i, "front_matter_annotated"]);
      expect([await r.head(), await r.read(`docs/r38x${i}.md`)]).toEqual([head0, d.stored]);
    }
    // What the server writes itself round-trips: a flow list stays as typed.
    const ok = await content.writeDoc(env.ctx, ada, { path: "docs/r38ok.md", text: "---\ntitle: T\ntags: [a, b]\n---\nE.\n" });
    const m = await verbs.setMeta(env.ctx, ada, { id: ok.id!, add_tags: ["c"] }) as { stored: string };
    expect(m.stored).toContain("tags: [a, b, c]");
  });

  test("#9: a title change with a base this workspace never had is refused base_unknown", async () => {
    const d = await content.writeDoc(env.ctx, ada, { path: "docs/r38base.md", text: "Body.\n" });
    expect(code(await fails(verbs.setMeta(env.ctx, ada, { id: d.id!, title: "New", base_rev: "r9999999" })))).toBe("base_unknown");
  });
});
