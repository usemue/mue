// The Docs session (src/web/doc-session.ts, plan r4 step 5): its transitions as named cases, every case of v1's
// test/doc-draft.test.ts and every finding of the old lineage as a named seed, then the model test: 200 seeds × 60
// steps against the fake server and three against the real one (2,000 and twenty when the Docs code changed, 50,000 with
// MUE_MODEL_LONG=1), and the deterministic cases of the oracle. The checks (O1–O8 and the quiesce's) are test/support/doc-model.ts's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { parseDoc } from "../src/domain/doc-pages.ts";
import { DocSession, isDirty, type Draft } from "../src/web/doc-session.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { FakeDocs } from "./support/fake-docs.ts";
import { minimize, runSeed, World, type Net } from "./support/doc-model.ts";
import { fake, seedFiles, seedTargets } from "./support/doc-seeds.ts";
import { DOCS_CHANGED, LONG } from "./support/docs-changed.ts";
import { realDocs } from "./support/real-docs.ts";

// ---- a scripted scene: the session, the fake server and the network under the test's hand ----

function scene(files: Record<string, string> = seedFiles()) {
  const srv = new FakeDocs(files);
  const w = new World(srv, "", seedTargets());
  const s = w.s;
  const sent = () => { w.pump(); return w.net.filter((n) => n.state === "queued"); };
  const run = async (n: Net) => { await w.execute(n); return n; };
  const answer = async (n: Net) => { if (n.state === "queued") await w.execute(n); w.deliver(n); };
  const lose = async (n: Net) => { if (n.state === "queued") await w.execute(n); w.deliver(n, true); };
  /** Everything sent until the network is quiet, answers in order. */
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      w.pump();
      const n = w.net[0];
      if (!n) return;
      await answer(n);
    }
    throw new Error("did not settle");
  };
  // Opened by path, the first read resolves its ID and re-keys it: the document's key after that.
  const open = async (t: { id: string } | { path: string }) => { const doc = s.doc(s.open(t))!; await settle(); return doc.key; };
  const draft = (docKey: string, file: string) => s.draftFor(docKey, file)!;
  const head = (p: string) => srv.headFiles.get(p) ?? null;
  return { srv, w, s, sent, run, answer, lose, settle, open, draft, head };
}
const by = (kind: string) => (n: Net) => n.req.kind === kind;

describe("saves (v1 doc-draft cases, rewritten on one text per file)", () => {
  test("an acknowledged save with no edits meanwhile is clean at the new revision", async () => {
    const { s, open, draft, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("Alpha body.", "Alpha body, edited."));
    s.requestSave(d.key);
    await settle();
    expect([isDirty(d), d.text, d.base.text, head("docs/alpha.md")]).toEqual([false, d.text, d.text, d.text]);
    expect(s.status(d.key)).toBe("saved");
  });

  test("S-QA001 / first save on line 1: typing on line 1 during a New document's create is kept onto the front matter the server inserted", async () => {
    const { s, sent, answer, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Line one" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    s.editBody(k, "Typed during the save. First words.\n");
    await answer(create!);
    const d = [...s.drafts.values()][0]!;
    expect(d.key).toMatch(/^doc:doc_fake\d+:line-one\.md$/);
    expect(d.conflict).toBeNull();
    expect(d.text).toMatch(/^---\nid: doc_fake\d+\ntitle: Line one\n---\nTyped during the save\. First words\.\n$/);
    s.requestSave(d.key);
    await settle();
    expect(head("docs/line-one.md")).toBe(d.text);
  });

  test("S-merged-typing: edits on the lines the server merged into are a conflict; the draft is kept", async () => {
    const { s, srv, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("Second paragraph.", "Second paragraph, mine."));
    s.requestSave(d.key);
    const [save] = sent();
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Alpha body, theirs."));
    s.edit(d.key, d.text.replace("Alpha body.", "Alpha body, typed."));
    const mine = d.text;
    await answer(save!);
    expect(d.conflict).not.toBeNull();
    expect(d.text).toBe(mine);
    expect(s.status(d.key)).toBe("conflict");
  });

  test("S-rename-raw-dirty / QA-007: a front-matter line typed in Raw during a rename survives with the new title", async () => {
    const files = { ...seedFiles(), "docs/plan/one.md": "---\ntitle: One\nowner: ada\nstatus: draft\n---\nPage one.\n" };
    const { s, open, draft, sent, answer } = scene(files);
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    const [rename] = sent().filter(by("rename"));
    s.edit(d.key, d.text.replace("status: draft\n", "status: draft\nnote: typed\n"));
    await answer(rename!);
    expect(d.text).toBe("---\ntitle: Uno\nowner: ada\nstatus: draft\nnote: typed\n---\nPage one.\n");
    expect([isDirty(d), d.conflict]).toEqual([true, null]);
  });

  test("a line typed right next to the title a rename changes is a conflict, as in git (two of the user's own edits compete, O8)", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    const [rename] = sent().filter(by("rename"));
    s.edit(d.key, d.text.replace("---\ntitle: One\n", "---\ntitle: One\nnote: typed\n"));
    const mine = d.text;
    await answer(rename!);
    expect([d.conflict !== null, d.text]).toEqual([true, mine]);
  });

  test("a front-matter edit to the line the server changed is a conflict (competing title intent and Raw title, O8): the draft is kept", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    const [rename] = sent().filter(by("rename"));
    s.edit(d.key, d.text.replace("title: One", "title: Eins"));
    await answer(rename!);
    expect(d.conflict).not.toBeNull();
    expect(d.text).toContain("title: Eins");
  });

  test("a body-only edit during a rename takes the stored front matter", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    const [rename] = sent().filter(by("rename"));
    s.editBody(d.key, "Page one, typed.\n");
    await answer(rename!);
    expect(d.text).toBe("---\ntitle: Uno\n---\nPage one, typed.\n");
  });

  test("a refused save keeps the draft as it is", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("id: doc_alpha", "id: doc_crlf"));
    s.requestSave(d.key);
    const [save] = sent();
    const mine = d.text;
    await answer(save!);
    expect([d.text, isDirty(d), d.failed !== null, s.status(d.key)]).toEqual([mine, true, true, "error"]);
  });

  test("S-two-saves / S-reversed-answers: a second save waits for the first; answers out of order or for an old ticket are dropped", async () => {
    const { s, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, `${d.text}One.\n`);
    s.requestSave(d.key);
    const first = sent();
    s.edit(d.key, `${d.text}Two.\n`);
    s.requestSave(d.key);
    expect(sent()).toEqual(first);
    const stale = { ...first[0]!.req } as typeof first[0]["req"];
    await answer(first[0]!);
    await settle();
    expect(head("docs/alpha.md")).toBe(d.text);
    // The first answer delivered again (an old ticket) changes nothing.
    s.deliver((stale as unknown as { ticket: never }).ticket, { ok: { path: "docs/alpha.md", id: "doc_alpha", rev: 1, stored: "old", parsed: { title: "", tags: [] }, merged: false } });
    expect(d.text).toBe(head("docs/alpha.md")!);
  });

  test("S-conflict-then-autosave / S-stale-refusal-compare: a conflict stops the lane; the refusal's Compare has their text, rev and author", async () => {
    const { s, srv, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Theirs."));
    s.edit(d.key, d.text.replace("Alpha body.", "Mine."));
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.conflict).toMatchObject({ theirsAuthor: "maya", theirsRev: d.base.rev + 1, ancestorRev: d.base.rev });
    expect(d.conflict!.theirs).toContain("Theirs.");
    s.edit(d.key, `${d.text}More.\n`);
    s.requestSave(d.key);
    expect(sent()).toEqual([]);
    // Keep mine: an explicit overwrite at their revision.
    s.resolveConflict(d.key, "mine");
    const [over] = sent();
    expect(over!.req.kind === "save" && over!.req.body["base_rev"]).toBe(`r${d.base.rev}`);
  });
});

describe("Restore (I5)", () => {
  test("S-restore-fails / A2: a failed Restore acknowledges nothing; the draft is kept", async () => {
    const { s, open, draft, sent, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, `${d.text}Saved first.\n`);
    s.requestSave(d.key);
    await settle();
    s.startOp(k, { kind: "restore", file: "alpha.md", rev: 99 });
    const [op] = sent().filter(by("op"));
    await w.execute(op!);
    w.deliver(op!);
    expect(s.doc(k)!.lock).toBeNull();
    expect(s.doc(k)!.opError).toBe("not_found");
    expect(d.text).toContain("Saved first.");
  });

  test("S-restore-conflicted (rewritten from v1's 'Restore replaces a conflict'): a conflicted draft refuses the op; resolve first", async () => {
    const { s, srv, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Theirs."));
    s.edit(d.key, d.text.replace("Alpha body.", "Mine."));
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 })).toEqual({ refused: "A page has a conflict: resolve it first." });
  });

  test("S-QA005 / S-replacing-remount: no edit is accepted while Restore runs, and what was typed before the lock is flushed first", async () => {
    const { s, open, draft, settle, head, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, `${d.text}Typed before the lock.\n`);
    const r = s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 });
    expect("opId" in r).toBe(true);
    // Raw opened during the op, the editor remounted: the lock is the session's, so every view is read-only.
    expect(s.edit(d.key, "Typed during the lock.\n")).toBe(false);
    expect(s.status(d.key)).toBe("locked");
    await settle();
    expect(w.faults).toEqual([]);
    expect(head("docs/alpha.md")).toBe(seedFiles()["docs/alpha.md"]!);
    expect(d.text).toBe(head("docs/alpha.md")!);
    // The flushed text is in the history: the save went before the restore.
    expect(w.srv instanceof FakeDocs && w.srv.commits.map((c) => c.kind)).toEqual(["seed", "backfill", "save", "restore"]);
  });
});

describe("live reads (I7)", () => {
  test("another writer's edit reaches a clean page; a dirty one, or one saving, keeps its text; an older epoch is dropped", async () => {
    const { s, srv, open, draft, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    const stale = s.read(k)!;
    w.net.push({ id: 900, req: stale, state: "queued", abandoned: false });
    await settle();
    expect(d.text).toContain("Theirs.");
    s.edit(d.key, `${d.text}Mine.\n`);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs again.\n`);
    w.net.push({ id: 901, req: s.read(k)!, state: "queued", abandoned: false });
    const mine = d.text;
    await w.execute(w.net.at(-1)!);
    w.deliver(w.net.at(-1)!);
    expect(d.text).toBe(mine);
    // A read from before an op's answer is dropped.
    expect(s.liveRead(k, 0, srv.payload("docs/alpha.md"))).toBe(false);
  });

  test("S-F2 / S-rawclose: Raw and WYSIWYG are views of one text; closing Raw writes nothing", async () => {
    const { s, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.setUi(k, "alpha.md", { raw: true });
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha\nnote: raw"));
    const v = d.version;
    s.setUi(k, "alpha.md", { raw: false });
    expect([d.version, d.text.includes("note: raw")]).toEqual([v, true]);
    // The editor's body edit keeps Raw's front matter.
    s.editBody(d.key, "New body.\n");
    expect(d.text).toBe("---\nid: doc_alpha\ntitle: Alpha\nnote: raw\n---\nNew body.\n");
  });
});

describe("title, tags and identity (I4, I6)", () => {
  test("first-save title/tags / S-meta-before-save: a title and tag typed on a New document go with its create; later ones follow by meta", async () => {
    const { s, open: _o, sent, answer, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    expect(create!.req.kind === "create" && create!.req.body).toMatchObject({ title: "Field notes", tags: ["garden"] });
    s.addIntent(k, { kind: "tag-add", value: "planner" });
    expect(sent().filter(by("meta"))).toEqual([]);
    await answer(create!);
    await settle();
    const doc = [...s.docs.values()].find((d) => d.title === "Field notes")!;
    expect(doc.key).toMatch(/^doc:doc_fake\d+$/);
    expect(doc.tags).toEqual(["garden", "planner"]);
    expect(head("docs/field-notes.md")).toContain("  - planner");
    expect(s.intents).toEqual([]);
  });

  test("S-meta-after-save / S-dirty-body-title-blur: a title committed while the body is dirty goes in order, and its answer merges into the typing", async () => {
    const { s, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Typed body.\n");
    s.typeHeader(k, { title: "Alpha, retitled" });
    s.commitHeader(k);
    const [meta] = sent();
    expect(meta!.req.kind).toBe("meta");
    s.editBody(d.key, "Typed body, more.\n");
    await answer(meta!);
    expect(d.text).toBe("---\nid: doc_alpha\ntitle: Alpha, retitled\n---\nTyped body, more.\n");
    s.requestSave(d.key);
    await settle();
    expect(head("docs/alpha.md")).toBe(d.text);
  });

  test("QA-006 / S-title-then-convert: a tag queued during a conversion is written to the document the conversion made", async () => {
    const { s, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.startOp(k, { kind: "add", title: "Second" });
    expect(s.addIntent(k, { kind: "tag-add", value: "garden" })).toBe(false);
    const [op] = sent().filter(by("op"));
    await answer(op!);
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    await settle();
    expect(head("docs/alpha/index.md")).toContain("  - garden");
    expect(s.doc(k)!.folder).toBe("docs/alpha");
  });

  test("gate #11: a tag removed then added again while the lane is busy stays added; intents go in order", async () => {
    const { s, open, draft, settle, head, sent } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "index.md");
    s.edit(d.key, d.text.replace("title: Plan", "title: Plan\nnote: busy"));
    s.requestSave(d.key);
    sent();
    s.addIntent(k, { kind: "tag-remove", value: "planner" });
    s.addIntent(k, { kind: "tag-add", value: "planner" });
    await settle();
    expect(head("docs/plan/index.md")).toContain("  - planner");
    expect(s.intents).toEqual([]);
  });

  test("gate #12: a document left and opened again reads again", async () => {
    const { s, open, sent, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    s.leave(k);
    await settle();
    expect(s.doc(k)).toBeUndefined();
    s.open({ id: "doc_alpha" });
    expect(sent().filter(by("read")).length).toBe(1);
  });

  test("gate #7: a read held from before an acknowledged Raw title save does not revert the header", async () => {
    const { s, open, draft, sent, answer, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const held = s.read(k)!;
    const n: Net = { id: 970, req: held, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha in Raw"));
    s.requestSave(d.key);
    await answer(sent().find(by("save"))!);
    w.deliver(n);
    expect(s.doc(k)!.title).toBe("Alpha in Raw");
  });

  test("gate #8: a drain blocked on a receipt that cannot be read aborts the op instead of holding the lock", async () => {
    const { s, open, draft, sent, lose, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Typed.\n");
    s.requestSave(d.key);
    await lose(sent()[0]!);
    const [receipt] = sent().filter(by("receipt"));
    await w.execute(receipt!);
    w.deliver(receipt!, true);
    expect(d.receiptError).not.toBeNull();
    s.startOp(k, { kind: "add", title: "Second" });
    sent();
    expect(s.doc(k)!.lock).toBeNull();
    expect(s.doc(k)!.opError).toContain("unknown");
  });

  test("gate 2 #4: a meta answer held from before a newer read does not regress the header", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "title", value: "Mine" });
    const [meta] = sent();
    await w.execute(meta!);
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Mine", "title: Later"));
    const n: Net = { id: 971, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
    w.deliver(meta!);
    expect(s.doc(k)!.title).toBe("Later");
  });

  test("gate 2 #5: a read answered after its document was left and opened again is never current", async () => {
    const { s, srv, open, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const old: Net = { id: 972, req: s.read(k)!, state: "queued", abandoned: false };
    await srv.other.deleteDoc("docs/alpha.md");
    w.net.push(old);
    await w.execute(old);
    w.net = w.net.filter((x) => x !== old);
    s.leave(k);
    await settle();
    const again = s.open({ id: "doc_alpha" });
    w.deliver(old);
    expect(s.doc(again)?.deleted ?? null).toBeNull();
  });

  test("gate 2 #8: a title another writer changed after the lane read it fails the intent (shown, retryable), never overwrites", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Theirs"));
    s.addIntent(k, { kind: "title", value: "Mine" });
    await answer(sent()[0]!);
    const i = s.intents[0]!;
    expect([i.state, i.error]).toEqual(["failed", "@maya changed the title since you read it (to “Theirs”): retry to replace it."]);
    expect(head("docs/alpha.md")).toContain("title: Theirs");
    await settle();
    s.retryIntent(i.id);
    await settle();
    expect(head("docs/alpha.md")).toContain("title: Mine");
  });

  test("an empty title, or one equal to the document's, changes nothing", async () => {
    const { s, open, sent } = scene();
    const k = await open({ id: "doc_alpha" });
    for (const t of ["", "  ", "Alpha"]) { s.typeHeader(k, { title: t }); s.commitHeader(k); }
    expect(sent()).toEqual([]);
    expect(s.intents).toEqual([]);
  });

  test("QA-008 / savemeta-problem-front / gate 2 #2: front matter broken in Raw saves byte for byte, keeps its ID, and a title over it is refused and shown", async () => {
    const { s, open, draft, sent, answer, settle, head, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: [half"));
    s.requestSave(d.key);
    await settle();
    expect(head("docs/alpha.md")).toBe(d.text);
    // A read of it still names the document (the indexed ID): never a deletion.
    w.net.push({ id: 960, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(s.doc(k)!.deleted).toBeNull();
    s.addIntent(k, { kind: "title", value: "Fixed" });
    await answer(sent()[0]!);
    expect(s.intents.map((i) => [i.kind, i.state])).toEqual([["title", "failed"]]);
    expect(head("docs/alpha.md")).toContain("title: [half");
  });

  test("a file with no ID (broken YAML at backfill, or outside docs/) opens read-only and is never saved from here", async () => {
    const text = "---\ntitle: [\n---\nBody.\n";
    const { s, open, sent, settle } = scene({ ...seedFiles(), "docs/broken.md": text });
    const k = await open({ path: "docs/broken.md" });
    expect(s.doc(k)!.unidentified).toBe(true);
    expect(s.doc(k)!.can).toEqual({ edit: false, restructure: false });
    // Shown with its text (ADR 0015), in a read-only draft: the canvas and Raw both read it (round 3,
    // correctness-doc-session-unidentified-blank).
    expect(s.draftsOf(k).map((d) => ({ text: d.text, readOnly: d.readOnly }))).toEqual([{ text, readOnly: true }]);
    const d = s.draftsOf(k)[0]!;
    expect(s.status(d.key)).toBe("readonly");
    expect(s.edit(d.key, "Changed.\n")).toBe(false);
    expect(s.editBody(d.key, "Changed.\n")).toBe(false);
    s.requestSave(d.key, true);
    expect(s.addIntent(k, { kind: "title", value: "Fixed" })).toBe(false);
    await settle();
    expect(s.draftsOf(k)[0]!.text).toBe(text);
    expect(sent()).toEqual([]);
  });

  test("S-two-new / shared new:: every New document has its own key; a second one's changes never mix with a first still saving", async () => {
    const { s, sent, answer, settle, head } = scene();
    const a = s.openNew(), b = s.openNew();
    expect(a).not.toBe(b);
    s.editBody(a, "First doc.\n");
    s.requestSave(a);
    const [ca] = sent();
    s.editBody(b, "Second doc.\n");
    s.addIntent(b, { kind: "title", value: "Second" });
    s.requestSave(b);
    await answer(ca!);
    await settle();
    expect(head("docs/untitled.md")).toContain("First doc.");
    expect(head("docs/second.md")).toContain("Second doc.");
  });

  test("S-R8high: an op is bound to the document it was asked on, never the one opened after", async () => {
    const { s, open, sent, answer, head } = scene();
    const a = await open({ id: "doc_alpha" });
    s.startOp(a, { kind: "delete-document" });
    const b = await open({ id: "doc_crlf" });
    void b;
    const ops = sent().filter(by("op"));
    for (const n of ops) await answer(n);
    expect(head("docs/alpha.md")).toBeNull();
    expect(head("docs/crlf.md")).not.toBeNull();
  });

  test("S-R9high / S-external-convert: another writer converts the file under a dirty draft: the body is rebased onto the page, never its front matter", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Alpha body.\n\nSecond paragraph, mine.\n");
    await srv.other.convert("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.moving).not.toBeNull();
    await settle();
    expect(d.path).toBe("docs/alpha/alpha.md");
    expect(head("docs/alpha/alpha.md")).toBe("---\ntitle: Alpha\n---\nAlpha body.\n\nSecond paragraph, mine.\n");
    expect(head("docs/alpha/index.md")).toContain("id: doc_alpha");
  });

  test("gate #2: a standalone docs/index.md converted under a dirty draft: the body goes to index-2.md, the manifest stays a manifest", async () => {
    const files = { ...seedFiles(), "docs/index.md": "---\nid: doc_home\ntitle: Home\n---\nHome body.\n" };
    const { s, srv, open, draft, settle, head, w } = scene(files);
    const k = await open({ id: "doc_home" });
    const d = draft(k, "index.md");
    s.editBody(d.key, "Home body, mine.\n");
    await srv.other.convert("docs/index.md");
    w.net.push({ id: 980, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    s.requestSave(d.key);
    await settle();
    expect(d.path).toBe("docs/index/index-2.md");
    expect(head("docs/index/index-2.md")).toBe("---\ntitle: Home\n---\nHome body, mine.\n");
    expect(head("docs/index/index.md")).toContain("pages:");
    expect(head("docs/index/index.md")).not.toContain("mine");
  });

  test("gate #10: recovery found by a read (no refused save to parse): Apply sends the retained front matter; the server applies its title and tags", async () => {
    const { s, srv, open, draft, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: From Raw\ntags:\n  - garden"));
    await srv.other.convert("docs/alpha.md");
    w.net.push({ id: 990, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(d.recovery?.title).toBeNull();
    expect(s.applyRecovery(d.key)).toBe(true);
    await settle();
    expect([s.doc(k)!.title, s.doc(k)!.tags]).toEqual(["From Raw", ["garden"]]);
  });

  test("backfill (B): two files that held one ID are two documents; each opened by path resolves to its own ID", async () => {
    const { s, open } = scene();
    const a = await open({ path: "docs/dup-a.md" });
    const b = await open({ path: "docs/dup-b.md" });
    expect(a).toBe("doc:doc_dup");
    expect(b).toMatch(/^doc:doc_fake\d+$/);
    expect(s.draftsOf(b)[0]!.text).toContain("Two of two.");
  });

  test("gate 2 #6: deleting a page whose front matter is in recovery keeps the recovery, as an orphan's", async () => {
    const { s, srv, open, draft, sent, answer, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha in Raw"));
    await srv.other.convert("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    await settle();
    expect(d.recovery).not.toBeNull();
    s.startOp(k, { kind: "delete-page", file: "alpha.md" });
    await settle();
    expect([s.draft(d.key) === d, d.orphan?.kind, d.recovery?.front]).toEqual([true, "page", "---\nid: doc_alpha\ntitle: Alpha in Raw\n---\n"]);
  });

  test("Raw metadata edit then external convert: the front matter goes to recovery (shown, counted unsaved), with the server's reading of it", async () => {
    const { s, srv, open, draft, sent, answer, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha in Raw\ntags:\n  - garden"));
    await srv.other.convert("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    await settle();
    expect(d.recovery).toMatchObject({ title: "Alpha in Raw", tags: ["garden"] });
    expect(s.unsaved(k).unload).toBe(true);
    expect(s.applyRecovery(d.key)).toBe(true);
    await settle();
    expect(s.doc(k)!.tags).toContain("garden");
    expect(s.doc(k)!.title).toBe("Alpha in Raw");
  });

  test("S-convert-404-before-ack / S-convert-404-after-ack / QA-009: a 404 by path from before an op's answer never shows Deleted document", async () => {
    for (const order of ["before", "after"] as const) {
      const { s, open, sent, answer, w } = scene();
      const k = await open({ path: "docs/legacy.md" });
      const doc = s.doc(k)!;
      // A read by the URL's path, sent before the conversion and answered after it: 404 with moved_to.
      const stale: Net = { id: 999, req: { kind: "read", docKey: k, epoch: doc.epoch, by: { path: "docs/legacy.md" } }, state: "queued", abandoned: false };
      s.startOp(k, { kind: "add", title: "Second" });
      const [op] = sent().filter(by("op"));
      await w.execute(op!);
      w.net.push(stale);
      await w.execute(stale);
      if (order === "before") { w.deliver(stale); await answer(op!); } else { await answer(op!); w.deliver(stale); }
      expect([order, doc.deleted]).toEqual([order, null]);
      expect(doc.folder).toBe("docs/legacy");
    }
  });

  test("S-page-deleted-dirty / S-doc-deleted-dirty: a page or document deleted under unsaved edits orphans the draft; each recovery", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Page one, unsaved.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.orphan).toMatchObject({ kind: "page", by: "maya" });
    expect(s.unsaved(k)).toMatchObject({ prompt: true, orphans: ["one.md"] });
    // Never written to its old target, never in a flush.
    expect(head("docs/plan/one.md")).toBeNull();
    // Rewritten for option B, rule 3 (no Save as a new page): the page's orphan is saved as a new document.
    expect(s.orphanToNew(d.key)).not.toBeNull();
    await settle();
    expect(s.draft(d.key)).toBeUndefined();
    expect([...srv.headFiles.entries()].some(([p, t]) => p !== "docs/plan/one.md" && t.includes("Page one, unsaved."))).toBe(true);
    // A whole document deleted: Save as a new document.
    const a = await open({ id: "doc_alpha" });
    const x = draft(a, "alpha.md");
    s.editBody(x.key, "Alpha, unsaved.\n");
    await srv.other.deleteDoc("docs/alpha.md");
    s.requestSave(x.key);
    await answer(sent()[0]!);
    expect(x.orphan?.kind).toBe("document");
    s.orphanToNew(x.key);
    await settle();
    expect([...srv.headFiles.values()].some((t) => t.includes("Alpha, unsaved."))).toBe(true);
  });

  test("S-lost-answer-then-type: a save whose answer is lost (plain, merged, opened by path) is read back by receipt; typing meanwhile is kept; no self-conflict", async () => {
    for (const kind of ["plain", "merged", "by path"] as const) {
      const { s, srv, open, draft, sent, lose, settle, head, w } = scene();
      const k = await open(kind === "by path" ? { path: "docs/legacy.md" } : { id: "doc_alpha" });
      const d = s.draftsOf(k)[0]!;
      if (kind === "merged") await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs at the end.\n`);
      s.editBody(d.key, `Mine at the top.\n${d.text.replace(/^---[\s\S]*?---\n/, "")}`);
      s.requestSave(d.key);
      await lose(sent()[0]!);
      s.editBody(d.key, `Typed after.\n${d.text.replace(/^---[\s\S]*?---\n/, "")}`);
      await settle();
      expect([kind, d.conflict, w.faults]).toEqual([kind, null, []]);
      s.requestSave(d.key);
      await settle();
      expect([kind, head(d.path!)]).toEqual([kind, d.text]);
      expect(d.text).toContain("Typed after.");
      expect(d.text).toContain("Mine at the top.");
      if (kind === "merged") expect(d.text).toContain("Theirs at the end.");
      void draft;
    }
  });

  test("create answer lost then retry: the receipt is applied first; the newer text goes out as a save, one document", async () => {
    const { s, srv, sent, lose, settle } = scene();
    const k = s.openNew();
    s.editBody(k, "First.\n");
    s.addIntent(k, { kind: "title", value: "Once" });
    s.requestSave(k);
    await lose(sent()[0]!);
    s.editBody(k, "First.\nNewer.\n");
    await settle();
    s.requestSave([...s.drafts.keys()][0]!);
    await settle();
    expect([...srv.created.values()]).toEqual([1]);
    expect(srv.headFiles.get("docs/once.md")).toContain("Newer.");
  });

  test("op A times out, op B runs, then A's late answer: only B's token is admitted", async () => {
    const { s, open, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_plan" });
    const a = s.startOp(k, { kind: "move", file: "one.md", to: { after: "two.md" } }) as { opId: number };
    const [opA] = sent().filter(by("op"));
    await w.execute(opA!);
    s.failOp(k, a.opId, "timeout");
    await settle();
    const b = s.startOp(k, { kind: "add", title: "B" }) as { opId: number };
    expect(b.opId).toBe(a.opId + 1);
    expect(s.answerOp(k, a.opId, (opA!.result as { ok: never }).ok)).toBe(false);
    expect(s.doc(k)!.lock?.opId).toBe(b.opId);
    await settle();
    expect(s.doc(k)!.lock).toBeNull();
    void answer;
  });

  test("S-flush-fails: a flush that conflicts aborts the op: unlocked, no verb sent, every text kept, and why", async () => {
    const { s, srv, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Theirs."));
    s.startOp(k, { kind: "add", title: "Second" });
    const [save] = sent();
    expect(save!.req.kind).toBe("save");
    await answer(save!);
    expect(s.doc(k)!.lock).toBeNull();
    expect(s.doc(k)!.opError).toContain("conflict");
    expect(sent().filter(by("op"))).toEqual([]);
    expect(d.text).toContain("Mine.");
  });

  test("S-op-timeout: an op that times out releases the lock, keeps every draft, and a read by ID settles what is stored", async () => {
    const { s, open, sent, settle, head, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const r = s.startOp(k, { kind: "add", title: "Second" }) as { opId: number };
    const [op] = sent().filter(by("op"));
    await w.execute(op!);
    w.net = w.net.filter((n) => n !== op);
    s.failOp(k, r.opId, "timeout");
    await settle();
    expect(head("docs/alpha/second.md")).not.toBeNull();
    expect(s.doc(k)!.folder).toBe("docs/alpha");
  });

  test("leave: discard drops exactly the conflicted, orphaned and untitled drafts; a plain leave keeps flushing, and the session forgets the document when nothing is left", async () => {
    const { s, open, draft, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Unsaved when I left.\n");
    s.typeHeader(k, { title: "Typed, not committed" });
    s.leave(k);
    await settle();
    expect(head("docs/alpha.md")).toContain("Unsaved when I left.");
    expect(head("docs/alpha.md")).toContain("title: Typed, not committed");
    expect(s.doc(k)).toBeUndefined();
    const n = s.openNew();
    s.editBody(n, "Untitled.\n");
    expect(s.unsaved(n).prompt).toBe(true);
    s.leave(n, { discard: true });
    expect(s.doc(n)).toBeUndefined();
  });

  test("transient UI is the session's, by document and file: a read never closes a menu or a panel (I8)", async () => {
    const { s, srv, open, settle, w } = scene();
    const k = await open({ id: "doc_plan" });
    s.setUi(k, "one.md", { menu: true, rename: "Half-typ", history: true });
    await srv.other.edit("docs/plan/one.md", (t) => `${t}Theirs.\n`);
    w.net.push({ id: 950, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(s.uiOf(k, "one.md")).toEqual({ menu: true, rename: "Half-typ", history: true });
  });
});

describe("gate round 3", () => {
  test("#3: a title queued while a body save merges another writer's title is refused, never overwrites it", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    s.addIntent(k, { kind: "title", value: "Mine" });
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Theirs"));
    await answer(save!);
    await settle();
    expect(head("docs/alpha.md")).toContain("title: Theirs");
    expect(s.intents.map((i) => i.state)).toEqual(["failed"]);
  });

  test("#5: a write to resend (its receipt said not committed) goes before the verb", async () => {
    const { s, open, draft, sent, lose, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Typed.\n");
    s.requestSave(d.key);
    const [save] = sent();
    // Lost before it ran: never committed.
    w.net = w.net.filter((n) => n !== save);
    w.deliverUncertain(save!);
    w.net = w.net.filter((n) => n !== save);
    s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 });
    const [receipt] = sent().filter(by("receipt"));
    await w.execute(receipt!);
    w.deliver(receipt!);
    const next = sent().map((n) => n.req.kind);
    expect(next).toEqual(["save"]);
    void lose;
  });

  test("#6: an orphan saved as a new document keeps its front matter (a title or field typed in Raw)", async () => {
    const { s, srv, open, draft, sent, answer, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha, mine\nowner: ada"));
    await srv.other.deleteDoc("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    s.orphanToNew(d.key);
    await settle();
    const made = [...srv.headFiles].find(([, t]) => t.includes("owner: ada"));
    expect(made?.[1]).toMatch(/title: Alpha, mine/);
  });

  test("#7: a read held from before a delivered deletion does not clear Deleted", async () => {
    const { s, srv, open, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const held: Net = { id: 975, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(held);
    await w.execute(held);
    await srv.other.deleteDoc("docs/alpha.md");
    const gone: Net = { id: 976, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(gone);
    await w.execute(gone);
    w.deliver(gone);
    w.deliver(held);
    expect(s.doc(k)!.deleted).not.toBeNull();
  });

  test("#8: a meta answer for the manifest, held across a conversion and a newer read, does not regress the header", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    await srv.other.convert("docs/alpha.md");
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    await w.execute(meta!);
    await srv.other.edit("docs/alpha/index.md", (t) => t.replace("title: Alpha", "title: Later"));
    const n: Net = { id: 977, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
    w.deliver(meta!);
    expect(s.doc(k)!.title).toBe("Later");
  });
});

describe("gate round 4", () => {
  test("#2: an orphan in recovery saved as a new document takes the recovery's front matter", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha in Raw\nowner: ada"));
    await srv.other.convert("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    await settle();
    expect(d.recovery).not.toBeNull();
    await srv.other.deleteDoc("docs/alpha/index.md");
    w.net.push({ id: 981, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(d.orphan).not.toBeNull();
    s.orphanToNew(d.key);
    await settle();
    expect([...srv.headFiles.values()].some((t) => t.includes("owner: ada") && t.includes("title: Alpha in Raw"))).toBe(true);
  });

  test("#3: a page save that advances the document's revision does not move a title intent's base past an unseen title change", async () => {
    const { s, srv, open, draft, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    await srv.other.edit("docs/plan/index.md", (t) => t.replace("title: Plan", "title: Theirs"));
    const one = draft(k, "one.md");
    s.editBody(one.key, "Page one, mine.\n");
    s.requestSave(one.key);
    await settle();
    expect(s.doc(k)!.title).toBe("Plan");
    s.addIntent(k, { kind: "title", value: "Mine" });
    await settle();
    expect(head("docs/plan/index.md")).toContain("title: Theirs");
    expect(s.intents.map((i) => i.state)).toEqual(["failed"]);
  });

  test("#4: an orphan never holds the key of a new page under the same name", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    await srv.other.addPage("docs/plan/index.md", "One");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.orphan).not.toBeNull();
    w.net.push({ id: 978, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    const fresh = s.draftFor(k, "one.md");
    expect([fresh && fresh !== d, fresh?.orphan ?? null, d.key.startsWith("orphan:")]).toEqual([true, null, true]);
  });

  test("#5 (rewritten for option B, rule 4: the read decides): a deletion reported by a save refusal retires the epoch, and a read shows it", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const held: Net = { id: 979, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(held);
    await w.execute(held);
    await srv.other.deleteDoc("docs/alpha.md");
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    await answer(sent().find(by("save"))!);
    w.deliver(held);
    // The held read, from the retired epoch, is not taken; the read asked after the refusal shows the deletion.
    expect(s.doc(k)!.loaded).toBe(false);
    await settle();
    expect(s.doc(k)!.deleted).not.toBeNull();
  });

  test("#6: a pending intent that fails during a lock aborts the op", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    const [rename] = sent();
    w.net = w.net.filter((n) => n !== rename);
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    // The rename's answer is lost; a read shows the page gone before the op.
    s.deliver((rename!.req as unknown as { ticket: never }).ticket, { refused: { status: 409, code: "anchor_gone" } });
    s.addIntent(k, { kind: "rename", value: "Uno again", file: "one.md" });
    const read: Net = { id: 980, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await w.execute(read);
    w.deliver(read);
    s.startOp(k, { kind: "add", title: "Three" });
    expect(sent().filter(by("op"))).toEqual([]);
    expect(s.doc(k)!.lock).toBeNull();
  });
});

describe("gate round 5", () => {
  test("#1: Add page with a deleted page's name never overwrites that page's orphan", async () => {
    const { s, srv, open, draft, sent, answer, settle } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Unsaved, mine.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.orphan).not.toBeNull();
    s.startOp(k, { kind: "add", title: "One" });
    await settle();
    expect(d.text).toContain("Unsaved, mine.");
    expect(s.draftFor(k, "one.md")).not.toBe(d);
  });

  test("#2 (rewritten for option B, rule 4: the read decides): a deletion reported during an op's flush stops the op and retires the epoch", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const held: Net = { id: 982, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(held);
    await w.execute(held);
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.startOp(k, { kind: "add", title: "Two" });
    await srv.other.deleteDoc("docs/alpha.md");
    await answer(sent().find(by("save"))!);
    w.deliver(held);
    expect([s.doc(k)!.lock, s.doc(k)!.loaded]).toEqual([null, false]);
    await settle();
    expect(s.doc(k)!.deleted).not.toBeNull();
  });

  test("#3: a second title queued behind the user's own first one is not refused by it", async () => {
    const { s, open, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "title", value: "First" });
    s.addIntent(k, { kind: "title", value: "Second" });
    await settle();
    expect(s.intents).toEqual([]);
    expect(head("docs/alpha.md")).toContain("title: Second");
  });

  test("#5 (low): a rename answered by its receipt names the page in the tree", async () => {
    const { s, open, sent, lose, settle } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    await lose(sent()[0]!);
    await settle();
    expect(s.pageTitle(k, "one.md")).toBe("Uno");
    expect(s.doc(k)!.pages[0]!.title).toBe("Uno");
  });
});

describe("gate round 6", () => {
  test("#1: Delete page chosen before another writer replaced the page never deletes the replacement", async () => {
    const { s, srv, open, sent, answer, settle, head, w } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    s.startOp(k, { kind: "delete-page", file: "one.md" });
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    await srv.other.addPage("docs/plan/index.md", "One");
    await answer(meta!);
    await settle();
    void w;
    expect(head("docs/plan/one.md")).toBe("---\ntitle: One\n---\n");
    expect(s.doc(k)!.opError).not.toBeNull();
  });

  test("#2: Apply queued behind a title from the same base still catches another writer's tag change", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "index.md");
    void d;
    s.addIntent(k, { kind: "title", value: "Mine" });
    s.addIntent(k, { kind: "front", value: "---\ntitle: Mine\ntags:\n  - mine\n---\n" });
    const [title] = sent();
    await srv.other.edit("docs/plan/index.md", (t) => t.replace("  - planner", "  - theirs"));
    await answer(title!);
    await settle();
    expect(head("docs/plan/index.md")).toContain("  - theirs");
    expect(s.intents.map((i) => [i.kind, i.state])).toEqual([["front", "failed"]]);
  });

  test("#3: a rename typed before a read replaced the page keeps its first base and is refused on the replacement", async () => {
    const { s, srv, open, settle, head, w } = scene();
    const k = await open({ id: "doc_plan" });
    s.typeHeader(k, { rename: "Uno", file: "one.md" });
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    await srv.other.addPage("docs/plan/index.md", "One");
    w.net.push({ id: 983, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    s.commitHeader(k);
    await settle();
    expect(head("docs/plan/one.md")).toBe("---\ntitle: One\n---\n");
    expect(s.intents.map((i) => i.state)).toEqual(["failed"]);
  });
});

describe("gate round 7", () => {
  test("#1: a subpage another writer adds while Delete page drains is never deleted with it", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    s.startOp(k, { kind: "delete-page", file: "one.md" });
    // Another writer adds a subpage under one.md before the tag write runs.
    await srv.other.edit("docs/plan/index.md", (t) => t.replace("  - file: one.md", "  - file: one.md\n    pages:\n      - file: one/kid.md"));
    srv.headFiles.set("docs/plan/one/kid.md", "---\ntitle: Kid\n---\nKid.\n");
    await answer(meta!);
    await settle();
    expect(head("docs/plan/one/kid.md")).not.toBeNull();
    expect(s.doc(k)!.opError).not.toBeNull();
  });

  test("#2: a rename's base is the revision of the title the tree shows, not the page's newer draft base", async () => {
    const { s, srv, open, draft, sent, settle, head, w } = scene();
    const k = await open({ id: "doc_plan" });
    const one = draft(k, "one.md");
    s.editBody(one.key, "Page one, mine.\n");
    s.requestSave(one.key);
    const [save] = sent();
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("title: One", "title: Theirs"));
    s.editBody(draft(k, "two.md").key, "Two, mine.\n");
    s.requestSave(draft(k, "two.md").key);
    const [save2] = sent().filter((n) => n !== save);
    // The older save (which merges their title) runs first; the newer one on another page answers first.
    await w.execute(save!);
    await w.execute(save2!);
    w.deliver(save2!);
    w.deliver(save!);
    expect(s.doc(k)!.pages[0]!.title).toBe("One");
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    await settle();
    expect(head("docs/plan/one.md")).toContain("title: Theirs");
    expect(s.intents.map((i) => i.state)).toEqual(["failed"]);
  });

  test("#4 (oracle): an orphan whose text changes after it was orphaned fails O1", async () => {
    const { s, srv, open, draft, sent, answer, w } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Unsaved.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    await w.check();
    d.text = "---\ntitle: One\n---\nUnsaved, but cut.\n";
    await w.check();
    expect(w.faults.map((f) => f.check)).toContain("O1");
  });
});

describe("gate round 8", () => {
  test("#1: a sibling moved under the page while Delete page drains is never deleted with it", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    s.startOp(k, { kind: "delete-page", file: "one.md" });
    await srv.other.edit("docs/plan/index.md", (t) => t.replace("  - file: two.md\n    pages:\n      - file: two/sub.md\n", "").replace("  - file: one.md\n", "  - file: one.md\n    pages:\n      - file: two.md\n        pages:\n          - file: two/sub.md\n"));
    await answer(meta!);
    await settle();
    expect(head("docs/plan/two.md")).not.toBeNull();
    expect(s.doc(k)!.opError).not.toBeNull();
  });

  test("#3: op tokens are unique across documents left and opened again", async () => {
    const { s, open, sent, w, settle } = scene();
    const k = await open({ id: "doc_plan" });
    const a = s.startOp(k, { kind: "add", title: "Slow" }) as { opId: number };
    const [opA] = sent().filter(by("op"));
    await w.execute(opA!);
    w.net = w.net.filter((n) => n !== opA);
    s.failOp(k, a.opId, "timeout");
    await settle();
    s.leave(k);
    await settle();
    const k2 = await open({ id: "doc_plan" });
    const b = s.startOp(k2, { kind: "move", file: "one.md", to: { after: "two.md" } }) as { opId: number };
    expect(b.opId).not.toBe(a.opId);
    expect(s.answerOp(k2, a.opId, (opA!.result as { ok: never }).ok)).toBe(false);
  });

  test("#4: retrying a failed rename is checked against the page's title as shown now", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("title: One", "title: Theirs"));
    s.addIntent(k, { kind: "rename", value: "Uno", file: "one.md" });
    await answer(sent()[0]!);
    const i = s.intents[0]!;
    expect(i.state).toBe("failed");
    await settle();
    // Another rename after the refetch the user saw, then a retry: refused again, never overwriting it.
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("title: Theirs", "title: Theirs again"));
    s.retryIntent(i.id);
    await settle();
    expect(head("docs/plan/one.md")).toContain("title: Theirs again");
    expect(s.intents.map((x) => x.state)).toEqual(["failed"]);
  });

  test("#5 (oracle): a transition that orphans a draft with other bytes than it had fails O1", async () => {
    const { s, srv, open, draft, sent, w } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Unsaved, whole.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    // The injected bug: the refusal's transition cuts the text as it orphans.
    const real = s.deliver.bind(s);
    s.deliver = (t, o) => { real(t, o); d.text = d.text.slice(0, 10); };
    w.deliver(save!);
    expect(w.faults.map((f) => f.check)).toContain("O1");
  });
});

describe("gate round 9", () => {
  test("#2: a confirmed discard keeps the typed title (it belongs to the document, not a discarded draft)", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const one = draft(k, "one.md");
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("Page one.", "Theirs."));
    s.editBody(one.key, "Mine.\n");
    s.requestSave(one.key);
    await answer(sent()[0]!);
    expect(one.conflict).not.toBeNull();
    s.typeHeader(k, { title: "Typed title" });
    s.leave(k, { discard: true });
    await settle();
    expect(head("docs/plan/index.md")).toContain("title: Typed title");
  });

  test("#6 (low): a receipt that cannot be read shows as an error, not saving", async () => {
    const { s, open, draft, sent, lose, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Typed.\n");
    s.requestSave(d.key);
    await lose(sent()[0]!);
    const [receipt] = sent().filter(by("receipt"));
    await w.execute(receipt!);
    w.deliver(receipt!, true);
    expect(s.status(d.key)).toBe("error");
  });
});

describe("gate round 10", () => {
  test("#2: a confirmed discard of a single file's conflict keeps its lane, so the typed title still saves", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Theirs."));
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.conflict).not.toBeNull();
    s.typeHeader(k, { title: "Typed" });
    s.leave(k, { discard: true });
    await settle();
    expect(head("docs/alpha.md")).toContain("title: Typed");
    expect(head("docs/alpha.md")).toContain("Theirs.");
  });
});

describe("gate round 11", () => {
  test("#3: a single file's conflict is retired by its conversion: front matter to recovery, the body merged onto the page", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Theirs"));
    s.edit(d.key, d.text.replace("title: Alpha", "title: Mine"));
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.conflict).not.toBeNull();
    await srv.other.convert("docs/alpha.md");
    w.net.push({ id: 984, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect([d.conflict, d.path, d.recovery?.front.includes("title: Mine")]).toEqual([null, "docs/alpha/alpha.md", true]);
    expect(srv.headFiles.get("docs/alpha/alpha.md")).toBe(d.base.text);
  });

  test("#4 (low): a second rename of a page queued behind the user's own first is not refused by it", async () => {
    const { s, open, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "rename", value: "First", file: "one.md" });
    s.addIntent(k, { kind: "rename", value: "Second", file: "one.md" });
    await settle();
    expect(s.intents).toEqual([]);
    expect(head("docs/plan/one.md")).toContain("title: Second");
  });
});

describe("gate round 12", () => {
  test("#1: a conflicted draft rebased by a conversion keeps an undo of its own committed body edit", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    const original = d.text;
    s.editBody(d.key, "Alpha body, edited.\n\nSecond paragraph.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Theirs"));
    // Undo the body edit and type a competing title before the merged answer arrives.
    s.edit(d.key, original.replace("title: Alpha", "title: Mine"));
    await answer(save!);
    expect(d.conflict).not.toBeNull();
    await srv.other.convert("docs/alpha.md");
    w.net.push({ id: 985, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(d.conflict).toBeNull();
    expect(d.text).toContain("Alpha body.\n");
    expect(d.text).not.toContain("edited");
  });

  test("#3: an orphan with a conflict no longer blocks ops (rewritten for option B, rule 3: an Add page goes through beside it)", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("Page one.", "Theirs."));
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.conflict).not.toBeNull();
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.resolveConflict(d.key, "mine");
    await settle();
    expect(d.orphan).not.toBeNull();
    expect(d.conflict).toBeNull();
    expect("opId" in s.startOp(k, { kind: "add", title: "Saved" })).toBe(true);
    await settle();
    expect(head("docs/plan/saved.md")).not.toBeNull();
    expect(d.text).toContain("Mine.");
  });
});

describe("gate round 13", () => {
  test("#1: a stale_base conflict rebased by a conversion keeps the remote edits and stays a conflict where it overlaps", async () => {
    const { s, srv, open, draft, sent, answer, settle, head, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Alpha, theirs.").replace("Second paragraph.", "Second, theirs."));
    s.editBody(d.key, "Alpha, mine.\n\nSecond paragraph.\n");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.conflict).not.toBeNull();
    await srv.other.convert("docs/alpha.md");
    w.net.push({ id: 986, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect(d.conflict).not.toBeNull();
    expect(head("docs/alpha/alpha.md")).toContain("Second, theirs.");
    expect(head("docs/alpha/alpha.md")).toContain("Alpha, theirs.");
  });

  test("#4: a tag removal queued behind an in-flight add, across a conversion, waits for it", async () => {
    const { s, srv, open, sent, answer, settle, head, w } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [add] = sent();
    s.addIntent(k, { kind: "tag-remove", value: "garden" });
    await srv.other.convert("docs/alpha.md");
    w.net.push({ id: 987, req: s.read(k)!, state: "queued", abandoned: false });
    await answer(w.net.find((n) => n.id === 987)!);
    expect(sent().filter(by("meta")).filter((n) => n !== add)).toEqual([]);
    await answer(add!);
    await settle();
    expect(head("docs/alpha/index.md")).not.toContain("garden");
  });

  test("#5: a conflicted page another writer deleted is orphaned by the read that shows it gone", async () => {
    const { s, srv, open, draft, sent, answer, settle, w } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("Page one.", "Theirs."));
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    w.net.push({ id: 988, req: s.read(k)!, state: "queued", abandoned: false });
    await settle();
    expect([d.orphan !== null, d.conflict]).toEqual([true, null]);
    expect("opId" in s.startOp(k, { kind: "add", title: "Three" })).toBe(true);
  });

  test("#6: a draft moving toward a page deleted meanwhile is orphaned without its move", async () => {
    const { s, srv, open, draft, sent, answer, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.convert("docs/alpha.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.moving).not.toBeNull();
    await srv.other.deletePage("docs/alpha/index.md", "alpha.md");
    await settle();
    expect([d.orphan !== null, d.moving]).toEqual([true, null]);
  });
});

describe("gate round 38", () => {
  test("#1 (rewritten for PR #261 F10): a read that came back not knowing is retried only for its own epoch; a reopen's confirming read that fails is retried, bounded, from its own", async () => {
    const { s, srv, open, sent, lose } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const old = doc.epoch;
    expect(s.retryRead(k, old)).not.toBeNull();
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    s.open({ id: "doc_alpha" });
    // The confirmation itself fails (a network error, a 5xx, a timeout).
    const [confirm] = sent().filter(by("read"));
    expect(confirm!.req).toMatchObject({ kind: "read", epoch: doc.epoch });
    await lose(confirm!);
    // A retry borrowed from a retired epoch never races it.
    expect(s.retryRead(k, old)).toBeNull();
    // From the current epoch, it is asked again, and its answer confirms.
    const retry = s.retryRead(k, doc.epoch);
    expect(retry).toMatchObject({ kind: "read", epoch: doc.epoch });
    expect(doc.deleted).not.toBeNull();
    s.liveRead(k, retry!.kind === "read" ? retry!.epoch : -1, srv.payload("docs/alpha.md"));
    expect([doc.deleted, doc.loaded, doc.confirm]).toEqual([null, true, false]);
  });

  test("PR #261 F10: a confirming read retried is bounded; Restore's reopen from the deleted view asks again, and it lands", async () => {
    const { s, srv, open, sent, lose, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    s.open({ id: "doc_alpha" });
    await lose(sent().filter(by("read"))[0]!);
    const tries: unknown[] = [];
    for (let i = 0; i < 10; i++) tries.push(s.retryRead(k, doc.epoch));
    // A few, then none: the deleted view is shown meanwhile, and opening it again asks again.
    expect(tries.filter(Boolean).length).toBeGreaterThan(0);
    expect(tries.filter(Boolean).length).toBeLessThan(10);
    expect(tries.at(-1)).toBeNull();
    // The deleted view's Restore (restoreGone) opens the document again: a new confirming read, which lands.
    s.open({ id: "doc_alpha" });
    expect(sent().filter(by("read")).length).toBe(1);
    await settle();
    expect([doc.deleted, doc.loaded]).toEqual([null, true]);
    void srv;
  });

  test("#2: a retained document opened again by ID reads again, and its old path claims nothing until that read lands", async () => {
    const { s, srv, open, draft, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "title", value: "Kept failing" });
    s.intents[0]!.state = "failed";
    s.leave(k);
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    expect(s.open({ id: "doc_alpha" })).toBe(k);
    expect(s.doc(k)!.loaded).toBe(false);
    expect(s.open({ path: "docs/alpha.md" })).not.toBe(k);
    await settle();
    expect(s.doc(k)!.path).toBe("docs/alpha-moved.md");
    void draft;
  });

  test("#3: a path read folding into a session never takes it back to an older revision, loaded or not", async () => {
    const { s, srv, open } = scene();
    const k = await open({ id: "doc_alpha" });
    const before = srv.payload("docs/alpha.md");
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    s.liveRead(k, s.doc(k)!.epoch, srv.payload("docs/alpha-moved.md"));
    const doc = s.doc(k)!;
    doc.epoch += 0;
    doc.loaded = false;
    const p = s.open({ path: "docs/alpha.md" });
    s.liveRead(p, s.doc(p)!.epoch, before);
    expect([doc.path, doc.rev]).toEqual(["docs/alpha-moved.md", srv.payload("docs/alpha-moved.md").rev]);
  });

  test("#12: a coded refusal on an opening read is shown, and the document is done loading", async () => {
    const { s } = scene();
    const k = s.open({ path: "docs//bad.md" });
    s.readFailed(k, s.doc(k)!.epoch, { status: 422, code: "bad_path", title: "bad path" } as never);
    expect([s.doc(k)!.loaded, s.doc(k)!.opError]).toEqual([true, "bad path"]);
  });
});

describe("rule 6 (after gate round 37) and gate round 37", () => {
  test("#1: a page another writer promoted (unlisted, file kept) is not opened through its former document's dirty draft", async () => {
    const { s, srv, open, draft } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.edit("docs/plan/index.md", (t) => t.replace("  - file: one.md\n", ""));
    s.liveRead(k, s.doc(k)!.epoch, srv.payload("docs/plan/index.md"));
    expect(s.open({ path: "docs/plan/one.md" })).not.toBe(k);
  });

  test("#2: Discard while a New document's create is in flight keeps what the create sent: no later save over it", async () => {
    const { s, sent, answer, settle, srv } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Two paragraphs" });
    s.editBody(k, "One.\n\nTwo.\n");
    s.requestSave(k);
    const [create] = sent();
    s.editBody(k, "One.\n");
    s.leave(k, { discard: true });
    await answer(create!);
    await settle();
    const stored = [...srv.headFiles.entries()].find(([p]) => p.startsWith("docs/two-paragraphs"))?.[1];
    expect(stored).toContain("Two.");
  });

  test("#3: no background read for a document whose reopen read is pending, nor for one shown deleted", async () => {
    const { s, open } = scene();
    const k = await open({ id: "doc_alpha" });
    expect(s.liveReads().length).toBeGreaterThan(0);
    s.readFailed(k, s.doc(k)!.epoch, { status: 404, code: "deleted" } as never);
    expect(s.liveReads().some((r) => r.kind === "read" && r.docKey === k)).toBe(false);
    s.open({ id: "doc_alpha" });
    expect(s.liveReads().some((r) => r.kind === "read" && r.docKey === k)).toBe(false);
  });

  test("rule 6: a title or tag change on front matter with a YAML comment is refused and shown failed; the draft is untouched", async () => {
    const { s, open, draft, settle, head } = scene({ ...seedFiles(), "docs/noted.md": "---\nid: doc_noted\ntitle: Noted # mind this\n---\nBody.\n" });
    const k = await open({ id: "doc_noted" });
    const d = draft(k, "noted.md");
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    await settle();
    expect([s.intents.map((i) => i.state), d.conflict, head("docs/noted.md")]).toEqual([["failed"], null, "---\nid: doc_noted\ntitle: Noted # mind this\n---\nBody.\n"]);
  });
});

describe("gate round 36", () => {
  test("#1: a single file's dirty draft holding its old path never makes that path open it: the path opens what is there now", async () => {
    const { s, srv, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    s.liveRead(k, s.doc(k)!.epoch, srv.payload("docs/alpha-moved.md"));
    expect(s.open({ path: "docs/alpha.md" })).not.toBe(k);
  });

  test("#2: a confirming read's stale 404 (older than a write's answer) is asked again, still confirming", async () => {
    const { s, open } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    s.open({ id: "doc_alpha" });
    doc.rev += 3;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", at_rev: doc.rev - 1 } as never);
    expect([doc.confirm, doc.loaded]).toEqual([true, false]);
    expect(s.read(k)).not.toBeNull();
  });

  test("#3: a path's moved_to folding into a retained session shown deleted opens it and asks a by-ID read", async () => {
    const { s, open, draft, sent } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.readFailed(k, s.doc(k)!.epoch, { status: 404, code: "deleted" } as never);
    s.leave(k);
    const p = s.open({ path: "docs/alpha.md" });
    s.readFailed(p, s.doc(p)!.epoch, { status: 404, code: "not_found", moved_to: { index: "docs/alpha/index.md", id: "doc_alpha", file: "alpha.md" } } as never);
    const doc = s.doc(k)!;
    expect([doc.left, doc.confirm, doc.loaded]).toEqual([false, true, false]);
    expect(sent().some((n) => n.req.kind === "read" && (n.req as { by: { id?: string } }).by.id === "doc_alpha")).toBe(true);
    expect(d.text).toContain("Mine.");
  });

  test("#4: a current deletion older than what a dropped read saw is not shown: read again", async () => {
    const { s, srv, open } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const old = doc.epoch;
    const r = s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 }) as { opId: number };
    s.failOp(k, r.opId, "timed out");
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    s.liveRead(k, old, srv.payload("docs/alpha.md"));
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", at_rev: srv.rev - 1 } as never);
    expect(doc.deleted).toBeNull();
    expect(s.read(k)).not.toBeNull();
  });

  test("#8: a path read folding into a locked session is read again once the op answers", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_plan" });
    expect("opId" in s.startOp(k, { kind: "add", title: "Two" })).toBe(true);
    const [op] = sent().filter(by("op"));
    await w.execute(op!);
    s.leave(k);
    await srv.other.edit("docs/plan/one.md", (t) => `${t}Theirs.\n`);
    const p = s.open({ path: "docs/plan" });
    s.liveRead(p, s.doc(p)!.epoch, srv.payload("docs/plan/index.md"));
    w.deliver(op!);
    expect(s.doc(k)!.loaded).toBe(false);
  });
});

describe("gate round 35", () => {
  test("#1: a path reopened after its document moved away opens what the path holds now, not the retained session", async () => {
    const { s, srv, open, draft, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "title", value: "Kept failing" });
    s.intents[0]!.state = "failed";
    s.leave(k);
    expect(s.doc(k)).toBeDefined();
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    const n = s.open({ path: "docs/alpha.md" });
    expect(n).not.toBe(k);
    await settle();
    // Nothing is there now: the path session says so; the retained one keeps its document and its failed intent.
    expect([s.doc(k)!.id, s.intents.map((i) => i.state)]).toEqual(["doc_alpha", ["failed"]]);
    void draft;
  });

  test("#3: a confirming read older than a write's answer is asked again: the reopened document shows", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    s.open({ id: "doc_alpha" });
    const [read] = sent().filter(by("read"));
    await w.execute(read!);
    await w.execute(meta!);
    w.deliver(meta!);
    w.deliver(read!);
    expect(doc.loaded).toBe(false);
    const [again] = sent().filter(by("read"));
    await w.execute(again!);
    w.deliver(again!);
    expect([doc.deleted, doc.loaded]).toEqual([null, true]);
    void srv;
  });

  test("#8: a path read folding into a session shown deleted never revives it: a by-ID read decides", async () => {
    const { s, srv, open } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const before = srv.payload("docs/alpha.md");
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    const p = s.open({ path: "docs/alpha.md" });
    expect(p).not.toBe(k);
    s.liveRead(p, s.doc(p)!.epoch, before);
    expect(doc.deleted).not.toBeNull();
    expect(s.read(k)).not.toBeNull();
  });

  test("#9: a session a path read folds into is the one being opened: a late save answer does not drop it", async () => {
    const { s, srv, open, draft, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Saved.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    s.leave(k);
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    const p = s.open({ path: "docs/alpha-moved.md" });
    s.liveRead(p, s.doc(p)!.epoch, srv.payload("docs/alpha-moved.md"));
    w.deliver(save!);
    expect(s.doc(k)).toBeDefined();
    expect(s.doc(k)!.left).toBe(false);
  });

  test("#11: a blur during a New document's create is done once the create answers clean", async () => {
    const { s, sent, answer } = scene();
    const k = s.openNew();
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    s.requestSave(k);
    await answer(create!);
    const d = [...s.drafts.values()][0]!;
    s.editBody(d.key, "First words. More.\n");
    expect(sent().filter(by("save"))).toEqual([]);
  });
});

describe("option B (after gate round 34) and gate round 34", () => {
  test("#2 / rule 4: a deleted multi-page document's folder, reused, opens by path: not the deleted session", async () => {
    const { s, open, draft } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    s.readFailed(k, s.doc(k)!.epoch, { status: 404, code: "deleted" } as never);
    expect(d.orphan).not.toBeNull();
    s.leave(k);
    expect(s.open({ path: "docs/plan" })).not.toBe(k);
    expect(s.open({ path: "docs/plan/index.md" })).not.toBe(k);
  });

  test("#3 / rule 4: a document shown deleted is not revived by a successful answer or a read; reopening decides", async () => {
    const { s, srv, open, draft, sent, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    expect(doc.deleted).not.toBeNull();
    s.liveRead(k, doc.epoch, srv.payload("docs/alpha.md"));
    expect(doc.deleted).not.toBeNull();
    void meta; void d;
    s.open({ id: "doc_alpha" });
    await settle();
    expect(doc.deleted).toBeNull();
  });

  test("#5 / rule 5: a body rebased onto a page whose front matter lost its closing line break starts on its own line", async () => {
    const { s, srv, open, draft, settle, head } = scene({ ...seedFiles(), "docs/empty.md": "---\nid: doc_empty\ntitle: Kept\n---\n" });
    const k = await open({ id: "doc_empty" });
    const d = draft(k, "empty.md");
    s.editBody(d.key, "Hello!\n");
    await srv.other.convert("docs/empty.md");
    await srv.other.edit("docs/empty/empty.md", (t) => t.replace(/\n$/, ""));
    s.liveRead(k, s.doc(k)!.epoch, srv.payload("docs/empty/index.md"));
    s.requestSave(d.key, true);
    await settle();
    const page = head("docs/empty/empty.md")!;
    expect(page).not.toContain("---Hello");
    expect(parseDoc("docs/empty/empty.md", page)).toMatchObject({ title: "Kept", body: "Hello!\n" });
  });

  test("#8 / rule 2: a rename refused document_moved is shown failed, never a conflict on the page, never replayed; the document is read again", async () => {
    const { s, open, draft, sent } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    const before = d.text;
    s.typeHeader(k, { rename: "Renamed", file: "one.md" });
    s.commitHeader(k);
    const [rename] = sent().filter(by("rename"));
    s.deliver(rename!.req.kind === "rename" ? rename!.req.ticket : (null as never), { refused: { status: 409, code: "document_moved", path: "docs/plan-moved/index.md" } as never });
    expect([d.conflict, d.text, s.intents.map((i) => i.state), s.doc(k)!.loaded]).toEqual([null, before, ["failed"], false]);
    expect(sent().filter(by("rename")).filter((n) => n !== rename)).toEqual([]);
  });

  test("#10: a blur while a body save is in flight is done once the save answers clean: the next keystroke waits for the autosave", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Saved.\n");
    s.requestSave(d.key);
    const [save] = sent();
    s.requestSave(d.key);
    await answer(save!);
    s.editBody(d.key, "Saved. One key.\n");
    expect(sent().filter(by("save"))).toEqual([]);
  });
});

describe("gate round 33", () => {
  test("#2: a deleted document's path, reused by a new one, opens the new one; the orphan stays with the old ID", async () => {
    const { s, srv, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.reuse("docs/alpha.md", "A new document.\n");
    s.readFailed(k, s.doc(k)!.epoch, { status: 404, code: "deleted", at_rev: srv.rev } as never);
    expect(d.orphan).not.toBeNull();
    s.leave(k);
    const n = s.open({ path: "docs/alpha.md" });
    expect(n).not.toBe(k);
    expect([s.drafts.get(d.key)?.docKey, s.drafts.get(d.key)?.text.includes("Mine.")]).toEqual([k, true]);
  });

  test("#4 (rewritten for option B, rule 3: no Save as a new page): Save as a new document takes the orphan's recovery front matter", async () => {
    const { s, srv, open, draft, sent, settle } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    d.recovery = { front: "---\ntitle: One\nprivate-note: single\n---\n", title: "One", tags: null };
    s.requestSave(d.key);
    sent();
    s.deliver(d.ticket!, { refused: { status: 409, code: "page_deleted" } as never });
    expect(s.orphanToNew(d.key)).not.toBeNull();
    await settle();
    expect([...srv.headFiles.values()].some((t) => t.includes("private-note: single") && t.includes("Mine."))).toBe(true);
  });

  test("#7: a title typed then Add page at once: the lock saves the title and the conversion goes through", async () => {
    const { s, open, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.typeHeader(k, { title: "Retitled" });
    s.commitHeader(k);
    expect("opId" in s.startOp(k, { kind: "add", title: "Two" })).toBe(true);
    await settle();
    expect(head("docs/alpha/index.md")).toContain("title: Retitled");
    expect(s.doc(k)!.opError).toBeNull();
  });

  test("#8: a successful read older than one a dropped read saw is not settled on: read again", async () => {
    const { s, srv, open } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const old = doc.epoch;
    const r = s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 }) as { opId: number };
    s.failOp(k, r.opId, "timed out");
    const before = srv.payload("docs/alpha.md");
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    s.liveRead(k, old, srv.payload("docs/alpha.md"));
    s.liveRead(k, doc.epoch, before);
    expect(doc.loaded).toBe(false);
    expect(s.read(k)).not.toBeNull();
  });

  test("#9: a blur while a tag write is in flight leaves no save request for the next keystroke", async () => {
    const { s, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent();
    s.requestSave(d.key);
    await answer(meta!);
    s.editBody(d.key, "One key.\n");
    expect(sent().filter(by("save"))).toEqual([]);
  });

  test("model seed 13883: a document shown deleted settles when retired epochs keep answering with newer deletions", async () => {
    expect((await runSeed(fake, 13883, 60, new Set([2, 8, 12, 13, 14, 16, 17, 18, 24, 25, 26, 29, 31, 32, 33, 34, 35, 36, 38, 42, 43, 46, 47, 49, 50, 51, 52, 56]))).faults).toEqual([]);
  });

  test("#10: an explicit Save on an empty New document with nothing typed makes nothing and leaves no request", async () => {
    const { s, sent } = scene();
    const k = s.openNew();
    s.requestSave(k, true);
    expect(sent()).toEqual([]);
    expect(s.drafts.get(k)!.wantSave).toBeNull();
  });
});

describe("gate round 32", () => {
  const refuse = (s: DocSession, d: Draft, problem: Record<string, unknown>) => {
    const t = d.ticket!;
    s.deliver(t, { refused: { status: 409, ...problem } as never });
  };

  test("#2: an orphan's old path is not its document's: opening that path opens whatever is there now", async () => {
    const { s, srv, open, draft, sent, answer } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    s.requestSave(d.key);
    await answer(sent()[0]!);
    expect(d.orphan).not.toBeNull();
    // The document's page list, as read now, no longer holds it (gate 37 #1: the page list decides, not a draft).
    s.liveRead(k, s.doc(k)!.epoch, srv.payload("docs/plan/index.md"));
    expect(s.open({ path: "docs/plan/one.md" })).not.toBe(k);
  });

  test("#3 (rewritten for option B, rule 4): a deletion shown from a current read stays until reopened; reopening reads it again", async () => {
    const { s, srv, open, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const old = doc.epoch;
    const r = s.startOp(k, { kind: "restore", file: "alpha.md", rev: 1 }) as { opId: number };
    s.failOp(k, r.opId, "timed out");
    expect(doc.loaded).toBe(false);
    s.liveRead(k, old, srv.payload("docs/alpha.md"));
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", at_rev: srv.rev + 1 } as never);
    expect(doc.deleted).not.toBeNull();
    // No other answer revives it; opening it again reads it, and the read (it is there) decides.
    s.liveRead(k, old, srv.payload("docs/alpha.md"));
    expect(doc.deleted).not.toBeNull();
    s.open({ id: "doc_alpha" });
    await settle();
    expect(doc.deleted).toBeNull();
  });

  test("#4: a document shown deleted, reopened, is read again; restored, it shows, and its orphan stays", async () => {
    const { s, open, draft, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Kept as an orphan.\n");
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted" } as never);
    expect([doc.deleted !== null, d.orphan !== null]).toEqual([true, true]);
    s.leave(k);
    expect(s.open({ id: "doc_alpha" })).toBe(k);
    await settle();
    expect(doc.deleted).toBeNull();
    expect([d.orphan !== null, d.text.includes("Kept as an orphan.")]).toEqual([true, true]);
  });

  test("#5: a body typed under front matter closed at the end of the file starts on its own line, the metadata kept", async () => {
    const fmOnly = "---\nid: doc_fmonly\ntitle: Kept\ntags: [a]\n---";
    const { s, open, draft, settle, head } = scene({ ...seedFiles(), "docs/fmonly.md": fmOnly });
    const k = await open({ id: "doc_fmonly" });
    const d = draft(k, "fmonly.md");
    s.editBody(d.key, "Hello\n");
    expect(d.text).toBe(`${fmOnly}\nHello\n`);
    s.requestSave(d.key, true);
    await settle();
    expect(parseDoc("docs/fmonly.md", head("docs/fmonly.md")!)).toMatchObject({ title: "Kept", tags: ["a"] });
  });

  test("#6: Save as new with front matter in recovery and the page's own edited: neither is lost", async () => {
    const { s, open, draft, sent } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.edit(d.key, d.text.replace("---\n", "---\nreview-note: page\n"));
    d.recovery = { front: "---\ntitle: One\nprivate-note: single\n---\n", title: "One", tags: null };
    s.requestSave(d.key);
    sent();
    refuse(s, d, { code: "page_deleted" });
    const nk = s.orphanToNew(d.key)!;
    expect(s.draftFor(nk, "untitled.md")!.text).toContain("private-note: single");
    expect(s.drafts.get(d.key)?.text).toContain("review-note: page");
  });

  test("#13: header input is refused while an op holds the document", async () => {
    const { s, open } = scene();
    const k = await open({ id: "doc_plan" });
    s.startOp(k, { kind: "add", title: "Two" });
    s.typeHeader(k, { title: "Typed under the lock" });
    s.typeHeader(k, { rename: "Renamed", file: "one.md" });
    s.commitHeader(k);
    expect([s.doc(k)!.typed.title, s.doc(k)!.typed.rename, s.intents]).toEqual([null, {}, []]);
  });

  test("#4 follow-up (model seed 2234): a deleted document opened again twice settles: one confirming read at a time", async () => {
    expect((await runSeed(fake, 2234, 60, new Set([2, 16, 37, 41, 42, 51, 58]))).faults).toEqual([]);
  });

  test("#14: a blur on a clean file leaves no save request: the next keystroke waits for the autosave", async () => {
    const { s, open, draft, sent } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.requestSave(d.key);
    s.editBody(d.key, "One key.\n");
    expect(sent().filter(by("save"))).toEqual([]);
  });
});

describe("gate round 31", () => {
  test("#3 (rewritten for option B, rule 4): a save refused as its document gone, during an op, stops the op and asks a read; the text is kept", async () => {
    const { s, srv, open, draft, sent } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine, kept.\n");
    s.requestSave(d.key);
    const [save] = sent();
    const doc = s.doc(k)!;
    expect("opId" in s.startOp(k, { kind: "add", title: "Two" })).toBe(true);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    s.liveRead(k, doc.epoch, srv.payload("docs/alpha.md"));
    expect(doc.missedRev).toBeGreaterThan(doc.rev);
    s.deliver(save!.req.kind === "save" ? save!.req.ticket : (null as never), { refused: { status: 409, code: "page_deleted", document_deleted: true, at_rev: doc.rev } as never });
    expect([doc.deleted, doc.lock, d.orphan !== null, d.text.includes("Mine, kept.")]).toEqual([null, null, true, true]);
    expect(sent().some(by("read"))).toBe(true);
  });

  test("#4 (rewritten for option B, rule 4): a Delete document answered after a newer revision was seen during its lock is shown deleted; reopened, the read decides", async () => {
    const { s, srv, open, draft, sent, w } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "An orphan to keep.\n");
    s.requestSave(d.key);
    const [save] = sent();
    s.deliver(save!.req.kind === "save" ? save!.req.ticket : (null as never), { refused: { status: 409, code: "page_deleted" } as never });
    expect(d.orphan).not.toBeNull();
    const doc = s.doc(k)!;
    const before = srv.payload("docs/plan/index.md");
    expect("opId" in s.startOp(k, { kind: "delete-document" })).toBe(true);
    const [op] = sent().filter(by("op"));
    await w.execute(op!);
    // Another writer restored it since: a read at a newer revision arrives while the lock holds.
    s.liveRead(k, doc.epoch, { ...before, rev: srv.rev + 1 });
    w.deliver(op!);
    expect(s.doc(k)!.deleted).not.toBeNull();
    expect(s.open({ id: "doc_plan" })).toBe(k);
    const [read] = sent().filter(by("read"));
    expect(read).toBeDefined();
    s.liveRead(k, s.doc(k)!.epoch, { ...before, rev: srv.rev + 1 });
    expect(s.doc(k)!.deleted).toBeNull();
    expect(d.text).toContain("An orphan to keep.");
  });

  test("#9: two (document, file) pairs that would spell one string keep their own panel state", () => {
    const { s } = scene();
    s.setUi("doc:doc_a", "b|x.md", { raw: true });
    expect(s.uiOf("doc:doc_a|b", "x.md")).toEqual({});
    expect(s.uiOf("doc:doc_a", "b|x.md")).toEqual({ raw: true });
  });
});

describe("gate round 30", () => {
  test("#6: a tag added in the header before the first save is added to the tags typed in Raw, never replacing them", async () => {
    const { s, settle, head } = scene();
    const k = s.openNew();
    s.edit(k, "---\ntitle: Research notes\ntags: [research, old]\n---\nBody.\n");
    s.addIntent(k, { kind: "tag-add", value: "review" });
    s.addIntent(k, { kind: "tag-remove", value: "old" });
    s.requestSave(k, true);
    await settle();
    const d = [...s.drafts.values()][0]!;
    const stored = head(d.path!)!;
    expect(parseDoc(d.path!, stored).tags).toEqual(["research", "review"]);
    expect([d.text, d.base.text, s.intents]).toEqual([stored, stored, []]);
  });

  test("#2 (rewritten for option B, rule 4): a save refused as its document gone never shows it deleted by itself: the text is kept and a read decides", async () => {
    const { s, srv, open, draft, sent } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine, kept.\n");
    s.requestSave(d.key);
    const [save] = sent();
    const doc = s.doc(k)!;
    // The refusal was resolved at a revision older than the one the session read since (the document restored).
    s.deliver(save!.req.kind === "save" ? save!.req.ticket : (null as never), { refused: { status: 409, code: "page_deleted", document_deleted: true, at_rev: doc.rev - 1 } as never });
    expect([doc.deleted, d.orphan !== null, d.text.includes("Mine, kept."), doc.loaded]).toEqual([null, true, true, false]);
    // The read finds it there (restored): it shows, the orphan's text stays recoverable.
    s.liveRead(k, doc.epoch, srv.payload("docs/alpha.md"));
    expect([doc.deleted, d.text.includes("Mine, kept.")]).toEqual([null, true]);
  });

  test("#10: two server-accepted IDs that would spell one key (doc_a with name:x.md, doc_a:name with x.md) keep their own drafts", async () => {
    const { s, open, draft } = scene({ ...seedFiles(), "docs/name:x.md": "---\nid: doc_a\n---\nA.\n", "docs/x.md": "---\nid: doc_a:name\n---\nB.\n" });
    const a = await open({ id: "doc_a" }), b = await open({ id: "doc_a:name" });
    const da = draft(a, "name:x.md"), db = draft(b, "x.md");
    expect(da).not.toBe(db);
    expect([da.path, da.text, db.path, db.text]).toEqual(["docs/name:x.md", "---\nid: doc_a\n---\nA.\n", "docs/x.md", "---\nid: doc_a:name\n---\nB.\n"]);
  });
});

describe("gate round 29", () => {
  const opOf = async (s: any, w: World, sent: () => Net[]) => {
    let op: Net | undefined;
    for (let i = 0; i < 10 && !op; i++) { op = sent().find(by("op")); if (!op) { const n = w.net[0]; if (n) { await w.execute(n); w.deliver(n); } } }
    return op!;
  };

  test("#5: a deletion answered after a Restore's answer retired its read: the session reads again and shows it deleted", async () => {
    const { s, srv, open, sent, w, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const old = srv.commits.at(-1)!.rev;
    await srv.other.edit("docs/alpha.md", (t) => `${t}Later.\n`);
    const read0: Net = { id: 1014, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read0);
    await w.execute(read0);
    w.deliver(read0);
    expect("opId" in s.startOp(k, { kind: "restore", file: "alpha.md", rev: old })).toBe(true);
    const op = await opOf(s, w, sent);
    await w.execute(op);
    const live: Net = { id: 1015, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(live);
    await srv.other.deleteDoc("docs/alpha.md");
    await w.execute(live);
    w.deliver(op);
    w.deliver(live);
    await settle();
    expect(s.doc(k)!.deleted).not.toBeNull();
  });

  test("#6: a read showing the document again after a deletion was shown: the confirming read is sent while it shows deleted", async () => {
    const { s, open, w, settle } = scene();
    const k = await open({ id: "doc_alpha" });
    const doc = s.doc(k)!;
    const pending: Net = { id: 1016, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(pending);
    await w.execute(pending);
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", title: "deleted", id: "doc_alpha", at_rev: doc.rev } as any);
    expect(doc.deleted).not.toBeNull();
    (pending.result as { ok: any }).ok.rev = doc.rev + 5;
    w.deliver(pending);
    await settle();
    expect(doc.confirm).toBe(false);
  });

  test("#7: save, type, a newer read, then the save's answer, then undo: the draft takes the newer stored text", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "A.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    const saved = d.text;
    s.editBody(d.key, "A.\nB.\n");
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    const live: Net = { id: 1017, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(live);
    await w.execute(live);
    w.deliver(live);
    w.deliver(save!);
    s.edit(d.key, saved);
    expect(d.text).toBe(head("docs/alpha.md")!);
    await settle();
  });
});

describe("gate round 28", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };
  const opOf = async (s: any, w: World, sent: () => Net[]) => {
    let op: Net | undefined;
    for (let i = 0; i < 10 && !op; i++) { op = sent().find(by("op")); if (!op) { const n = w.net[0]; if (n) { await w.execute(n); w.deliver(n); } } }
    return op!;
  };

  test("#1: Restore chosen with a tag write in flight and an unsaved body: the flushed save never makes another writer's edit seen", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const old = srv.commits.at(-1)!.rev;
    const d = draft(k, "alpha.md");
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent().filter(by("meta"));
    s.editBody(d.key, "Alpha body.\n\nSecond paragraph.\n\nMine.\n");
    expect("opId" in s.startOp(k, { kind: "restore", file: "alpha.md", rev: old })).toBe(true);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs, unseen.\n`);
    await answer(meta!);
    await settle();
    expect(head("docs/alpha.md")).toContain("Theirs, unseen.");
  });

  test("#1, the rule: a save flushed from a base newer than what the op saw never advances the op's seen revision", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const old = srv.commits.at(-1)!.rev;
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Alpha body.\n\nMine.\n");
    expect("opId" in s.startOp(k, { kind: "restore", file: "alpha.md", rev: old })).toBe(true);
    const seen = s.doc(k)!.lock!.seen["alpha.md"];
    // What the real server's tag answer does: the lane's base moves to the stored text, another writer's edit in it.
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs, unseen.\n`);
    d.base = { rev: srv.commits.at(-1)!.rev, text: head("docs/alpha.md")! };
    d.text = `${head("docs/alpha.md")!}Mine.\n`;
    const save = sent().find(by("save"))!;
    await answer(save);
    expect(s.doc(k)!.lock?.seen["alpha.md"] ?? seen).toBe(seen);
    await settle();
    expect(head("docs/alpha.md")).toContain("Theirs, unseen.");
  });

  test("#6: an op's answer that retires a read which saw a newer edit: the session reads again", async () => {
    const { s, srv, open, sent, w, settle, draft } = scene();
    const k = await open({ id: "doc_plan" });
    expect("opId" in s.startOp(k, { kind: "add", title: "Third" })).toBe(true);
    const op = await opOf(s, w, sent);
    await w.execute(op);
    await srv.other.edit("docs/plan/one.md", (t) => `${t}Theirs, later.\n`);
    const live: Net = { id: 1011, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(live);
    await w.execute(live);
    w.deliver(op);
    w.deliver(live);
    await settle();
    expect(draft(k, "one.md").text).toContain("Theirs, later.");
  });

  test("#7: a deletion seen while an op held the document is read again after the op answers", async () => {
    const { s, srv, open, sent, w, settle } = scene();
    const k = await open({ id: "doc_plan" });
    expect("opId" in s.startOp(k, { kind: "add", title: "Third" })).toBe(true);
    const op = await opOf(s, w, sent);
    await w.execute(op);
    await srv.other.deleteDoc("docs/plan/index.md");
    const live: Net = { id: 1012, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(live);
    await w.execute(live);
    w.deliver(live);
    w.deliver(op);
    await settle();
    expect(s.doc(k)!.deleted).not.toBeNull();
  });

  test("#8: an edit undone after a newer read came in while dirty: the draft shows the newer stored text, never 'saved' at the old one", async () => {
    const { s, srv, open, draft, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    const before = d.text;
    s.edit(d.key, `${before}Mine.\n`);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs.\n`);
    await readNow(s, w, k, 1013);
    s.edit(d.key, before);
    expect(d.text).toBe(head("docs/alpha.md")!);
    s.requestSave(d.key, true);
    await settle();
    expect(d.text).toBe(head("docs/alpha.md")!);
  });
});

describe("gate round 27", () => {
  test("#1: Restore chosen while a tag write is in flight: another writer's edit the tag write kept is never erased by the Restore", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const old = srv.commits.at(-1)!.rev;
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent().filter(by("meta"));
    expect("opId" in s.startOp(k, { kind: "restore", file: "alpha.md", rev: old })).toBe(true);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs, unseen.\n`);
    await answer(meta!);
    await settle();
    expect(head("docs/alpha.md")).toContain("Theirs, unseen.");
  });

  test("#6: a live update that came while an op held the document is read again after the op answers", async () => {
    const { s, srv, open, sent, w, settle, draft } = scene();
    const k = await open({ id: "doc_plan" });
    expect("opId" in s.startOp(k, { kind: "add", title: "Third" })).toBe(true);
    let op: Net | undefined;
    for (let i = 0; i < 10 && !op; i++) { op = sent().find(by("op")); if (!op) { const n = w.net[0]; if (n) { await w.execute(n); w.deliver(n); } } }
    await w.execute(op!);
    await srv.other.edit("docs/plan/one.md", (t) => `${t}Theirs, later.\n`);
    const live: Net = { id: 1010, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(live);
    await w.execute(live);
    w.deliver(live);
    w.deliver(op!);
    await settle();
    expect(draft(k, "one.md").text).toContain("Theirs, later.");
  });
});

describe("gate round 26", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };

  test("#1: Delete page chosen while a tag write is in flight: another writer's later edit of that page is never deleted unseen", async () => {
    const { s, srv, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    const [meta] = sent().filter(by("meta"));
    expect("opId" in s.startOp(k, { kind: "delete-page", file: "one.md" })).toBe(true);
    await srv.other.edit("docs/plan/one.md", (t) => `${t}Theirs, unseen.\n`);
    await answer(meta!);
    await settle();
    expect(head("docs/plan/one.md")).toContain("Theirs, unseen.");
  });

  test("#2: a file made again with its old ID is refused (retired); a conversion read whose file was made after the draft's base keeps the unsaved text as an orphan", async () => {
    const { s, srv, open, draft, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    // Deleted, then made again with the same ID in a later commit: refused, nothing changes (decision after round 27).
    expect(await srv.other.recreate("docs/alpha.md", head("docs/alpha.md")!.replace("Alpha body.", "Replacement body."))).toBeNull();
    // The session's own guard, should a read ever say the converted file was made after the draft's base.
    await srv.other.convert("docs/alpha.md");
    const r = await srv.call("docs.document", { id: "doc_alpha" });
    const p = (r as { ok: any }).ok;
    p.became = { ...p.became, since: d.base.rev + 1 };
    s.liveRead(k, s.doc(k)!.epoch, p);
    await settle();
    expect(head("docs/alpha/alpha.md")).not.toContain("Mine.");
    expect(d.orphan).not.toBeNull();
    expect(d.text).toContain("Mine.");
    const page = s.draftFor(k, "alpha.md")!;
    expect([page.orphan, page.path]).toEqual([null, "docs/alpha/alpha.md"]);
  });

  test("#3: a New draft cleared while its create was in flight, then handed over: the conflict keeps the empty text as an orphan", async () => {
    const { s, srv, sent, w } = scene();
    const k = s.openNew();
    s.edit(k, "---\ntitle: Raw\n---\nBody.\n");
    s.addIntent(k, { kind: "title", value: "Header" });
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.edit(k, "");
    s.leave(k);
    const path = [...srv.headFiles.keys()].find((p) => p.startsWith("docs/header"))!;
    const id = /id: (doc_fake\d+)/.exec(srv.headFiles.get(path)!)![1]!;
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    w.deliver(create!);
    expect([...s.drafts.values()].filter((x) => x.orphan).map((x) => x.text)).toEqual([""]);
  });
});

describe("gate round 25", () => {
  test("#2: a stale read retired while loading tells the store (the session bumps), so the new read is sent without a manual pump", async () => {
    const { s, srv, open, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const old: Net = { id: 1007, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(old);
    await w.execute(old);
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Newer"));
    const fresh: Net = { id: 1008, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(fresh);
    await w.execute(fresh);
    w.deliver(fresh);
    s.doc(k)!.loaded = false;
    const v = s.version;
    w.deliver(old);
    expect(s.version).toBeGreaterThan(v);
  });

  test("#3: a create whose answer finds a conflict (Raw edited meanwhile) hands its text over as an orphan, never merged and autosaved", async () => {
    const { s, srv, sent, w, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    s.editBody(k, "First.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.edit(k, "---\nmine: raw\n---\nFirst.\n");
    s.leave(k);
    const id = /id: (doc_fake\d+)/.exec(srv.headFiles.get("docs/field-notes.md")!)![1]!;
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    w.deliver(create!);
    await settle();
    expect(head("docs/field-notes.md")).toContain("  - garden");
    expect([...s.drafts.values()].some((x) => x.orphan && x.text.includes("mine: raw"))).toBe(true);
  });
});

describe("gate round 24", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };

  test("#1: a verified folder move whose destination page is replaced before the read: the save is refused, the text kept", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    w.net = w.net.filter((n) => n !== save);
    await srv.other.moveFolder("docs/plan", "docs/plan2");
    const rev = srv.commits.at(-1)!.rev;
    s.deliver((save!.req as { ticket: any }).ticket, { refused: { status: 409, code: "target_moved", title: "moved", moved_to: { path: "docs/plan2/one.md", file: "one.md", id: "doc_plan", rev, text: head("docs/plan2/one.md") } } });
    await srv.other.deletePage("docs/plan2/index.md", "one.md");
    await srv.other.addPage("docs/plan2/index.md", "One");
    const replacement = head("docs/plan2/one.md")!;
    await readNow(s, w, k, 1004);
    await settle();
    expect(head("docs/plan2/one.md")).toBe(replacement);
    expect([...s.drafts.values()].some((x) => x.orphan && x.text.includes("Mine."))).toBe(true);
  });

  test("#3: a title still being typed in New when its create answers into the session opened by ID goes along", async () => {
    const { s, srv, sent, w } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.typeHeader(k, { title: "Field notes, typed" });
    const id = /id: (doc_fake\d+)/.exec(srv.headFiles.get("docs/field-notes.md")!)![1]!;
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    w.deliver(create!);
    expect(s.doc(opened)!.typed.title).toBe("Field notes, typed");
  });

  test("#4: a read older than the session's revision is stale while loading too, and the read is asked again", async () => {
    const { s, srv, open, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const old: Net = { id: 1005, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(old);
    await w.execute(old);
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Newer"));
    await readNow(s, w, k, 1006);
    const doc = s.doc(k)!;
    doc.loaded = false;
    const epoch = doc.epoch;
    w.deliver(old);
    expect(doc.title).toBe("Newer");
    expect(doc.epoch).toBeGreaterThan(epoch);
    expect(sent().some((n) => n.req.kind === "read" && n.req.docKey === k)).toBe(true);
  });
});

describe("gate round 23", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };

  test("#1: a verified move whose destination moves again before the read: unsaved text never lands on a page sharing the old name", async () => {
    const { s, srv, open, draft, sent, answer, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.move("docs/alpha.md", "docs/beta.md");
    s.requestSave(d.key);
    await answer(sent().find(by("save"))!);
    expect(d.moving?.path).toBe("docs/beta.md");
    await srv.other.convert("docs/beta.md");
    await srv.other.addPage("docs/beta/index.md", "Alpha");
    const unrelated = head("docs/beta/alpha.md")!;
    await readNow(s, w, k, 1002);
    await settle();
    expect(head("docs/beta/alpha.md")).toBe(unrelated);
    expect([...s.drafts.values()].some((x) => x.text.includes("Mine."))).toBe(true);
    expect([...s.drafts.values()].filter((x) => x.path === "docs/beta/alpha.md" && x.text.includes("Mine."))).toEqual([]);
  });

  test("#3: a stale deletion answer is ignored while a read is pending too", async () => {
    const { s, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    const doc = s.doc(k)!;
    doc.loaded = false;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", title: "deleted", id: "doc_alpha", at_rev: doc.rev - 1 } as any);
    expect([doc.deleted, d.orphan]).toEqual([null, null]);
  });

  test("#4: a title typed when the document was deleted is kept as a failed intent, and counts as unsaved before it is committed", async () => {
    const { s, open } = scene();
    const k = await open({ id: "doc_alpha" });
    s.typeHeader(k, { title: "Typed" });
    expect(s.unsaved(k).unload).toBe(true);
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", title: "deleted", id: "doc_alpha", at_rev: doc.rev + 1 } as any);
    s.leave(k);
    expect(s.intents.filter((i) => i.docKey === k).map((i) => [i.kind, i.value, i.state])).toEqual([["title", "Typed", "failed"]]);
    expect(s.doc(k)).toBeDefined();
  });

  test("#5: a create recovered by receipt without a document payload reads the document again, so Add page is allowed", async () => {
    const { s, sent, lose, settle } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    await lose(create!);
    await settle();
    const doc = [...s.docs.values()].find((x) => x.title === "Field notes")!;
    expect([doc.loaded, doc.can.restructure]).toEqual([true, true]);
    expect("opId" in s.startOp(doc.key, { kind: "add", title: "Second" })).toBe(true);
    await settle();
  });

  test("low: a tag added while a dirty renamed single file's new key is reserved goes through its one draft", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    await readNow(s, w, k, 1003);
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    sent();
    expect(s.intents.filter((i) => i.state === "failed")).toEqual([]);
    await settle();
    expect(s.intents.filter((i) => i.state === "failed")).toEqual([]);
    expect(head("docs/alpha-moved.md")).toContain("  - garden");
  });

  test("model seed 20340: a page saved while its manifest does not parse is never sent to the manifest", async () => {
    const r = await runSeed(fake, 20340, 60, new Set([2, 14, 15, 17, 19, 21, 23, 24, 26, 28, 29, 31]));
    expect(r.faults).toEqual([]);
  });

  test("model seed 6279: a clean draft with front matter in recovery still takes newer stored text", async () => {
    const r = await runSeed(fake, 6279, 60, new Set([11, 17, 20, 26, 28, 29, 37, 46, 50, 53]));
    expect(r.faults).toEqual([]);
  });
});

describe("gate round 22", () => {
  test("#1: a file renamed, converted, then given an unrelated page with its old name: unsaved text never moves onto that page", async () => {
    const { s, srv, open, draft, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.move("docs/alpha.md", "docs/beta.md");
    await srv.other.convert("docs/beta.md");
    await srv.other.addPage("docs/beta/index.md", "Alpha");
    const unrelated = head("docs/beta/alpha.md")!;
    expect(unrelated).not.toBeNull();
    const read: Net = { id: 1001, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await w.execute(read);
    w.deliver(read);
    await settle();
    expect(head("docs/beta/alpha.md")).toBe(unrelated);
    expect([...s.drafts.values()].some((x) => x.text.includes("Mine.") && (x.orphan || x.path === "docs/beta/beta.md"))).toBe(true);
  });

  test("#3: a by-ID deletion answer resolved at an older revision than the session holds is stale", async () => {
    const { s, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", title: "deleted", id: "doc_alpha", at_rev: doc.rev - 1 } as any);
    expect([doc.deleted, d.orphan]).toEqual([null, null]);
  });
});

describe("gate round 21", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };

  test("#2: a page whose folder another writer moved, Raw front matter edited: the whole text follows the page, no recovery", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.edit(d.key, d.text.replace(/^---\n/, "---\nnote: mine\n"));
    s.requestSave(d.key);
    const [save] = sent();
    w.net = w.net.filter((n) => n !== save);
    await srv.other.moveFolder("docs/plan", "docs/plan2");
    s.deliver((save!.req as { ticket: any }).ticket, { refused: { status: 409, code: "target_moved", title: "moved", moved_to: { path: "docs/plan2/one.md", file: "one.md", id: "doc_plan" } } });
    await readNow(s, w, k, 998);
    expect([d.path, d.recovery, d.orphan]).toEqual(["docs/plan2/one.md", null, null]);
    expect(d.text).toContain("note: mine");
    await settle();
    expect(head("docs/plan2/one.md")).toContain("note: mine");
  });

  test("#3: a by-path read answered after the same document was opened by ID and locked by Add page: the lock stands", async () => {
    const { s, sent, w, settle } = scene();
    const byPath = s.open({ path: "docs/alpha.md" });
    const slow = sent().find((n) => n.req.kind === "read" && n.req.docKey === byPath)!;
    await w.execute(slow);
    const k = s.open({ id: "doc_alpha" });
    expect(k).not.toBe(byPath);
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === k)!;
    await w.execute(read);
    w.deliver(read);
    expect("opId" in s.startOp(k, { kind: "add", title: "Second" })).toBe(true);
    const lock = s.doc(k)!.lock;
    w.deliver(slow);
    expect(s.doc(k)!.lock).toBe(lock);
    expect(s.edit(s.draftFor(k, "alpha.md")!.key, "Typed while locked.\n")).toBe(false);
    await settle();
    expect(s.doc(k)!.lock).toBeNull();
    expect(s.doc(k)!.folder).toBe("docs/alpha");
  });

  test("#4: a deletion answer older than the revision the session holds (restored under its ID since) is stale", async () => {
    const { s, open, draft } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    const doc = s.doc(k)!;
    s.readFailed(k, doc.epoch, { status: 404, code: "deleted", title: "deleted", deleted: { rev: doc.rev - 1, author: "maya" } } as any);
    expect([doc.deleted, d.orphan]).toEqual([null, null]);
  });

  test("low: a tag added while the renamed file's key is reserved goes through the one draft, not failed", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    await readNow(s, w, k, 999);
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    sent();
    expect(s.intents.filter((i) => i.state === "failed")).toEqual([]);
    w.deliver(save!);
    await settle();
    expect(s.intents.filter((i) => i.state === "failed")).toEqual([]);
    expect(head("docs/alpha-moved.md")).toContain("  - garden");
  });
});

describe("gate round 20", () => {
  const readNow = async (s: any, w: World, k: string, id: number) => {
    const n: Net = { id, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(n);
    await w.execute(n);
    w.deliver(n);
  };

  test("#1: two Raw front matter edits across two renames of the file are both kept and saved (no recovery replaced)", async () => {
    const { s, srv, open, draft, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.edit(d.key, d.text.replace("title: Alpha", "title: Alpha\nfirst: 1"));
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    await readNow(s, w, k, 995);
    s.edit(d.key, d.text.replace("first: 1", "first: 1\nsecond: 2"));
    await srv.other.move("docs/alpha-moved.md", "docs/alpha-moved-moved.md");
    await readNow(s, w, k, 996);
    expect(d.recovery).toBeNull();
    s.requestSave(d.key);
    await settle();
    expect(head("docs/alpha-moved-moved.md")).toContain("first: 1\nsecond: 2");
    expect([...s.drafts.values()].filter((x) => x.orphan)).toEqual([]);
  });

  test("#2: a rename read while a save is in flight never makes a second writable draft; the one draft follows the file", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    s.editBody(d.key, "Mine.\n\nTyped while it was in flight.\n");
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    await readNow(s, w, k, 997);
    expect(s.drafts.get(`doc:doc_alpha:alpha-moved.md`) ?? null).toBeNull();
    w.deliver(save!);
    await settle();
    const live = [...s.drafts.values()].filter((x) => x.docKey === k && !x.orphan);
    expect(live).toEqual([d]);
    expect(d.path).toBe("docs/alpha-moved.md");
    expect(head("docs/alpha-moved.md")).toContain("Typed while it was in flight.");
  });

  test("#3: a create answered before the ID read: the orphan it leaves is never taken for the converted file by Add page", async () => {
    const { s, srv, sent, w, settle } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.editBody(k, "First.\n\nTyped in New.\n");
    s.leave(k);
    const id = /id: (doc_fake\d+)/.exec(srv.headFiles.get("docs/field-notes.md")!)![1]!;
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    w.deliver(create!);
    await w.execute(read);
    w.deliver(read);
    expect("opId" in s.startOp(opened, { kind: "add", title: "Second" })).toBe(true);
    await settle();
    const page = s.draftFor(opened, "field-notes.md")!;
    expect([page.orphan, page.path]).toEqual([null, "docs/field-notes/field-notes.md"]);
    expect([...s.drafts.values()].filter((x) => x.orphan).map((x) => x.text.includes("Typed in New."))).toEqual([true]);
  });
});

describe("gate round 19", () => {
  test("#2: an orphan kept from a late create is never rekeyed over the writable page when its document is converted", async () => {
    const { s, srv, sent, w, settle } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Index" });
    s.editBody(k, "First.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.editBody(k, "First.\n\nTyped in New.\n");
    s.leave(k);
    const id = /id: (doc_fake\d+)/.exec(srv.headFiles.get("docs/index.md")!)![1]!;
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    expect("opId" in s.startOp(opened, { kind: "add", title: "Second" })).toBe(true);
    w.deliver(create!);
    await settle();
    const page = s.draftFor(opened, "index-2.md")!;
    expect([page.orphan, page.path]).toEqual([null, "docs/index/index-2.md"]);
    expect(page.text).toBe(srv.headFiles.get("docs/index/index-2.md")!);
    expect([...s.drafts.values()].filter((d) => d.orphan).map((d) => d.text.includes("Typed in New."))).toEqual([true]);
  });

  test("#4: a file another writer renamed with docs.batch, its ID kept: the unsaved draft follows it and saves there", async () => {
    const { s, srv, open, draft, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    await srv.other.move("docs/alpha.md", "docs/alpha-moved.md");
    s.requestSave(d.key);
    await settle();
    expect([d.orphan, d.path, d.file]).toEqual([null, "docs/alpha-moved.md", "alpha-moved.md"]);
    expect(head("docs/alpha-moved.md")).toContain("Mine.");
    expect([...s.drafts.values()].filter((x) => x.orphan)).toEqual([]);
  });

  test("#4 follow-up (model seed 3756): a file moved while a metadata write was in flight: the draft follows it once the write settles", async () => {
    const r = await runSeed(fake, 3756, 60, new Set([14, 19, 30, 31, 33, 34, 40, 42, 43, 44, 50, 51, 54, 55]));
    expect(r.faults).toEqual([]);
  });
});

describe("gate round 18", () => {
  const madeId = (srv: FakeDocs) => /id: (doc_fake\d+)/.exec([...srv.headFiles.entries()].find(([p]) => p.startsWith("docs/field"))![1])![1]!;

  test("#1: a late create answer meets the document opened by ID while a Restore holds it: the text typed in New is kept as an orphan", async () => {
    const { s, srv, sent, w, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    const made = srv.commits.at(-1)!.rev;
    s.editBody(k, "First words.\n\nTyped in New after the save.\n");
    s.leave(k);
    const opened = s.open({ id: madeId(srv) });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    expect("opId" in s.startOp(opened, { kind: "restore", file: "field-notes.md", rev: made })).toBe(true);
    w.deliver(create!);
    await settle();
    expect([...s.drafts.values()].some((d) => d.orphan && d.text.includes("Typed in New after the save."))).toBe(true);
    expect(s.doc(opened)!.lock).toBeNull();
    expect(head("docs/field-notes.md")).toContain("First words.");
  });

  test("#2: a title queued in New while its create was in flight reads from the create's revision, so another writer's title is not overwritten", async () => {
    const { s, srv, sent, w, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.addIntent(k, { kind: "title", value: "Mine, later" });
    s.leave(k);
    const id = madeId(srv);
    await srv.other.edit("docs/field-notes.md", (t) => t.replace("title: Field notes", "title: Theirs"));
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    w.deliver(create!);
    await settle();
    expect(head("docs/field-notes.md")).toContain("title: Theirs");
  });

  test("#4: a New document with only a title, left without discarding, is made", async () => {
    const { s, srv, settle } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.leave(k);
    await settle();
    expect(srv.headFiles.get("docs/field-notes.md")).toContain("title: Field notes");
    expect(s.intents).toEqual([]);
  });
});

describe("gate round 17", () => {
  const madeId = (srv: FakeDocs) => /id: (doc_fake\d+)/.exec([...srv.headFiles.entries()].find(([p]) => p.startsWith("docs/field"))![1])![1]!;

  test("#1: a create answered late, after its document was opened by ID and typed into: that session is kept, with both texts", async () => {
    const { s, srv, sent, w, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.editBody(k, "First words.\n");
    s.requestSave(k);
    const [create] = sent();
    await w.execute(create!);
    s.editBody(k, "First words.\n\nTyped in New after the save.\n");
    s.leave(k);
    const id = madeId(srv);
    const opened = s.open({ id });
    const read = sent().find((n) => n.req.kind === "read" && n.req.docKey === opened)!;
    await w.execute(read);
    w.deliver(read);
    const doc = s.doc(opened)!;
    const d = s.draftFor(opened, "field-notes.md")!;
    s.editBody(d.key, "Typed by ID.\n\nFirst words.\n");
    w.deliver(create!);
    expect(s.doc(`doc:${id}`)).toBe(doc);
    expect(s.draftFor(`doc:${id}`, "field-notes.md")).toBe(d);
    expect(d.text).toContain("Typed by ID.");
    expect(d.text).toContain("Typed in New after the save.");
    await settle();
    expect(head("docs/field-notes.md")).toContain("Typed by ID.");
    expect(head("docs/field-notes.md")).toContain("Typed in New after the save.");
  });

  test("#4: a New document with a title and an empty body is made by an explicit save", async () => {
    const { s, srv, sent, settle } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Field notes" });
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    s.requestSave(k, true);
    const [create] = sent();
    expect(create!.req.kind).toBe("create");
    await settle();
    const text = srv.headFiles.get("docs/field-notes.md")!;
    expect(text).toContain("title: Field notes");
    expect(text).toContain("  - garden");
    expect(s.intents).toEqual([]);
  });
});

describe("gate round 16", () => {
  test("#2: a title typed over our own pending title keeps that title's base, so another writer's title is never overwritten", async () => {
    const { s, srv, open, sent, w, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.typeHeader(k, { title: "First" });
    s.commitHeader(k);
    const [meta] = sent().filter(by("meta"));
    await srv.other.edit("docs/alpha.md", (t) => t.replace("title: Alpha", "title: Theirs"));
    const read: Net = { id: 994, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await answer(read);
    expect(s.shownTitle(k)).toBe("First");
    s.typeHeader(k, { title: "Second" });
    await answer(meta!);
    s.commitHeader(k);
    await settle();
    expect(head("docs/alpha.md")).toContain("title: Theirs");
  });

  test("#6: a title or tag applied after a coded save refusal does not let an autosave retry the save", async () => {
    const { s, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    w.net = w.net.filter((n) => n !== save);
    s.deliver((save!.req as { ticket: any }).ticket, { refused: { status: 403, code: "forbidden", title: "You may not edit this file" } });
    s.requestSave(d.key);
    s.addIntent(k, { kind: "tag-add", value: "garden" });
    await settle();
    expect(head("docs/alpha.md")).toContain("  - garden");
    expect(head("docs/alpha.md")).not.toContain("Mine.");
    expect(d.failed).toBe("You may not edit this file");
  });
});

describe("gate round 15", () => {
  test("#3: a save that committed before a conversion whose read came first: the draft moves to the page, with its later text", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    await srv.other.convert("docs/alpha.md");
    await srv.other.edit("docs/alpha/alpha.md", (t) => `${t}Theirs, on the page.\n`);
    const read: Net = { id: 991, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await w.execute(read);
    w.deliver(read);
    w.deliver(save!);
    await settle();
    expect(d.path).toBe("docs/alpha/alpha.md");
    expect(d.text).toBe(head("docs/alpha/alpha.md")!);
    expect(d.text).toContain("Theirs, on the page.");
    expect(s.status(d.key)).not.toBe("unsaved");
  });

  test("#4: a page deleted and made again under the same name while a save waited: the refusal orphans the text, the new page gets a draft", async () => {
    const { s, srv, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    const gone: Net = { id: 992, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(gone);
    await w.execute(gone);
    w.deliver(gone);
    await srv.other.addPage("docs/plan/index.md", "One");
    expect(head("docs/plan/one.md")).not.toBeNull();
    await w.execute(save!);
    const back: Net = { id: 993, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(back);
    await w.execute(back);
    w.deliver(back);
    w.deliver(save!);
    await settle();
    expect(d.orphan).not.toBeNull();
    expect(d.text).toContain("Mine.");
    const fresh = s.draftFor(k, "one.md")!;
    expect(fresh).not.toBe(d);
    expect([fresh.orphan, fresh.text]).toEqual([null, head("docs/plan/one.md")!]);
  });

  test("#5: a title typed while our previous title was in flight is not refused by that title", async () => {
    const { s, open, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.typeHeader(k, { title: "First" });
    s.commitHeader(k);
    const [meta] = sent().filter(by("meta"));
    s.typeHeader(k, { title: "Second" });
    await answer(meta!);
    s.commitHeader(k);
    await settle();
    expect(head("docs/alpha.md")).toContain("title: Second");
    expect(s.intents.filter((i) => i.state === "failed")).toEqual([]);
  });

  test("#6: a save refused with a code is tried again by an explicit save, never by an autosave", async () => {
    const { s, open, draft, sent, w, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    w.net = w.net.filter((n) => n !== save);
    s.deliver((save!.req as { ticket: any }).ticket, { refused: { status: 403, code: "forbidden", title: "You may not edit this file" } });
    expect(d.failed).toBe("You may not edit this file");
    s.requestSave(d.key);
    expect(sent().filter(by("save"))).toEqual([]);
    s.requestSave(d.key, true);
    expect(sent().filter(by("save")).length).toBe(1);
    await settle();
    expect(head("docs/alpha.md")).toContain("Mine.");
    expect(d.failed).toBeNull();
  });
});

describe("gate round 14", () => {
  test("#2: a page deleted while its refused save was in flight is orphaned when the refusal arrives, never left in conflict", async () => {
    const { s, srv, open, draft, sent, w, settle } = scene();
    const k = await open({ id: "doc_plan" });
    const d = draft(k, "one.md");
    await srv.other.edit("docs/plan/one.md", (t) => t.replace("Page one.", "Theirs."));
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    await srv.other.deletePage("docs/plan/index.md", "one.md");
    const read: Net = { id: 989, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await w.execute(read);
    w.deliver(read);
    w.deliver(save!);
    expect([d.orphan !== null, d.conflict]).toEqual([true, null]);
    expect("opId" in s.startOp(k, { kind: "add", title: "Three" })).toBe(true);
    await settle();
  });

  test("#3: a newer read held back by a save in flight is applied when the save answers", async () => {
    const { s, srv, open, draft, sent, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "Mine.\n");
    s.requestSave(d.key);
    const [save] = sent();
    await w.execute(save!);
    await srv.other.edit("docs/alpha.md", (t) => `${t}Theirs, later.\n`);
    const read: Net = { id: 990, req: s.read(k)!, state: "queued", abandoned: false };
    w.net.push(read);
    await w.execute(read);
    w.deliver(read);
    w.deliver(save!);
    expect(d.text).toContain("Theirs, later.");
    expect(d.text).toBe(srv.headFiles.get("docs/alpha.md")!);
  });

  test("#4 (rewritten for option B, rule 2): two titles queued across a conversion are refused (document_moved), shown failed; a retry lands", async () => {
    const { s, srv, open, draft, sent, answer, settle, head } = scene();
    const k = await open({ id: "doc_alpha" });
    s.addIntent(k, { kind: "title", value: "First" });
    s.addIntent(k, { kind: "title", value: "Second" });
    await srv.other.convert("docs/alpha.md");
    const [meta] = sent().filter(by("meta"));
    await answer(meta!);
    await settle();
    expect(head("docs/alpha/index.md")).not.toContain("title: Second");
    expect(s.intents.map((i) => [i.value, i.state])).toEqual([["First", "failed"], ["Second", "failed"]]);
    s.retryIntent(s.intents[1]!.id);
    await settle();
    expect(head("docs/alpha/index.md")).toContain("title: Second");
    expect(["saved", "clean"]).toContain(s.status(draft(k, "index.md").key));
  });

  test("#2/#3 follow-up (model seed 13): a read held for a draft whose file moved meanwhile never becomes its base", async () => {
    const r = await runSeed(fake, 13, 60, new Set([17, 24, 35, 42, 45, 46, 47, 56, 57]));
    expect(r.faults).toEqual([]);
  });
});

describe("the model", () => {
  const SEEDS = LONG ? 50_000 : DOCS_CHANGED ? 2_000 : 200, STEPS = 60;

  test(`${SEEDS} seeds × ${STEPS} steps against the fake server: O1–O8, and after the quiesce every draft, marker, intent and create key`, async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = await runSeed(fake, seed, STEPS);
      for (const [k, v] of Object.entries(r.world.seen)) seen[k] = (seen[k] ?? 0) + v;
      if (r.faults.length) {
        const m = await minimize(fake, seed, STEPS);
        console.error(`seed ${seed} failed; replay: runSeed(fake, ${seed}, ${STEPS}, new Set(${JSON.stringify(m?.steps)}))\n${m?.log.join("\n")}`);
        expect(r.faults).toEqual([]);
      }
    }
    // Not a vacuous pass: every path of the state model was taken.
    for (const k of ["conflict", "orphan", "recovery", "lock:flush", "save:merged", "save:stale_base", "save:target_moved", "save:page_deleted", "save:uncertain", "receipt:committed", "receipt:not_committed", "create:uncertain", "meta:ok", "rename:ok", "op:docs.pages:add", "op:docs.restore:", "op:docs.delete:", "op:uncertain"]) {
      expect([k, (seen[k] ?? 0) > 0]).toEqual([k, true]);
    }
  }, 3_600_000);

  test("deterministic: a remote edit, a read, then Restore earlier passes; a remote edit then Delete page passes", async () => {
    for (const op of ["restore", "delete-page"] as const) {
      const { s, srv, open, settle, w } = scene();
      const k = await open({ id: "doc_plan" });
      await srv.other.edit("docs/plan/one.md", (t) => `${t}OTHER#900 by maya\n`);
      w.others.add("OTHER#900");
      w.net.push({ id: 960, req: s.read(k)!, state: "queued", abandoned: false });
      await settle();
      s.startOp(k, op === "restore" ? { kind: "restore", file: "one.md", rev: 1 } : { kind: "delete-page", file: "one.md" });
      await settle();
      await w.quiesce();
      await w.final();
      expect([op, w.faults]).toEqual([op, []]);
      expect(srv.headFiles.get("docs/plan/one.md")?.includes("OTHER#900") ?? false).toBe(false);
    }
  });

  test("deterministic (gate #13): an injected bug that moves the user's text to another page must fail O1", async () => {
    const { s, open, draft, w } = scene();
    const k = await open({ id: "doc_plan" });
    const one = draft(k, "one.md"), two = draft(k, "two.md");
    s.editBody(one.key, "MINE#950 typed on page one\n");
    w.mine.add("MINE#950");
    w.home.set("MINE#950", one);
    await w.check();
    expect(w.faults).toEqual([]);
    // The bug: the text lands on page two, and page one loses it.
    two.text = `${two.text}MINE#950 typed on page one\n`;
    one.text = one.base.text;
    await w.check();
    expect(w.faults.map((f) => f.check)).toContain("O1");
  });

  test("deterministic (gate 2 #7): an injected bug that moves a body line into the front matter must fail O1", async () => {
    const { s, open, draft, w } = scene();
    const k = await open({ id: "doc_alpha" });
    const d = draft(k, "alpha.md");
    s.editBody(d.key, "MINE#951 in the body\nAlpha body.\n");
    w.mine.add("MINE#951");
    w.home.set("MINE#951", d);
    await w.check();
    expect(w.faults).toEqual([]);
    d.text = d.text.replace("MINE#951 in the body\n", "").replace("title: Alpha", "title: Alpha\nnote: MINE#951 in the body");
    await w.check();
    expect(w.faults.map((f) => f.check)).toContain("O1");
  });

  test("deterministic: an injected bug that reverts a remote edit (saves sent as blind overwrites) must fail", async () => {
    class Overwrites extends World {
      override pump() {
        super.pump();
        for (const n of this.net) if (n.req.kind === "save" && n.state === "queued") n.req.body["base_rev"] = `r${(this.srv as FakeDocs).rev}`;
      }
    }
    const srv = new FakeDocs(seedFiles());
    const w = new Overwrites(srv, "", seedTargets());
    const k = w.s.open({ id: "doc_alpha" });
    await w.quiesce();
    const d = w.s.draftFor(k, "alpha.md")!;
    w.s.editBody(d.key, "MINE#901 mine\n");
    w.mine.add("MINE#901");
    await srv.other.edit("docs/alpha.md", (t) => `${t}OTHER#902 by maya\n`);
    w.others.add("OTHER#902");
    w.s.requestSave(d.key);
    await w.quiesce();
    await w.final();
    expect(w.faults.map((f) => f.check)).toContain("Q3");
  });
});

describe("the model against the real server", () => {
  let env: TestEnv;
  let ada: Actor, claude: Actor;
  beforeAll(async () => {
    env = await testEnv();
    ada = env.actor("ada");
    claude = env.actor("claude");
  });
  afterAll(() => env.close());

  const SEEDS = DOCS_CHANGED ? 20 : 3;

  test(`${SEEDS} seeds on a temporary repo with the real writeDoc and verbs hold the fake to the server`, async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const prefix = `s${seed}-`;
      const make = async () => ({ srv: await realDocs(env.ctx, ada, claude, prefix, seedFiles(prefix)), docs: seedTargets(prefix), prefix });
      const r = await runSeed(make, seed, 60);
      if (r.faults.length) console.error(`real seed ${seed}:\n${r.world.log.join("\n")}`);
      expect([seed, r.faults]).toEqual([seed, []]);
    }
  }, 900_000);
});

describe("PR #261 fix round 1", () => {
  test("F5 / QA-261-01: a content event during the opening read is remembered, and one read follows once the opening settles", async () => {
    const { s, srv, w, sent, run, settle, draft } = scene();
    const k = s.open({ id: "doc_alpha" });
    const [opening] = sent().filter(by("read"));
    // The server answers the opening read, then another writer changes the document before that answer lands.
    await run(opening!);
    await srv.other.edit("docs/alpha.md", (t) => t.replace("Alpha body.", "Alpha body, theirs."));
    expect(s.doc(k)!.loaded).toBe(false);
    // The content event: nothing to send while the opening read is pending.
    expect(s.liveReads()).toEqual([]);
    w.deliver(opening!);
    // The old snapshot settled the opening; the event it missed asks one read now.
    const follow = sent().filter(by("read"));
    expect(follow.length).toBe(1);
    await settle();
    expect(draft(s.doc(k)!.key, "alpha.md").text).toContain("Alpha body, theirs.");
    expect(sent().filter(by("read")).length).toBe(0);
  });

  test("F6 / QA-261-02: a New document's file UI moves with its draft on the create's re-key", async () => {
    const { s, settle, head } = scene();
    const k = s.openNew();
    s.addIntent(k, { kind: "title", value: "Raw typed" });
    s.setUi(k, "untitled.md", { panel: "raw" });
    // Front matter typed in Raw is kept by the create.
    s.edit(k, "---\nsummary: typed in Raw\n---\nBody from Raw.\n");
    s.requestSave(k);
    await settle();
    const d = [...s.drafts.values()][0]!;
    expect(d.file).toBe("raw-typed.md");
    expect(head("docs/raw-typed.md")).toContain("summary: typed in Raw");
    expect(s.uiOf(d.docKey, "raw-typed.md")).toEqual({ panel: "raw" });
    expect([...s.ui.keys()].filter((x) => (JSON.parse(x) as string[])[1] === "untitled.md")).toEqual([]);
  });
});

describe("PR #261 fix round 4", () => {
  test("outside-docs-delete: an identified single file outside docs/ ({edit: true, restructure: false}) is deleted with one op; its page ops, and a multi-page document without restructure, are still refused", async () => {
    const { s, open, sent, settle, head } = scene({ ...seedFiles(), "learnings/note.md": "---\nid: doc_note\ntitle: Note\n---\nA learning.\n" });
    const k = await open({ id: "doc_note" });
    // The payload as the server answers it outside docs/: editable, never converted.
    expect(s.doc(k)!.can).toEqual({ edit: true, restructure: false });
    expect(s.startOp(k, { kind: "add", title: "Two" })).toEqual({ refused: "You may not change this document's pages." });
    expect("opId" in s.startOp(k, { kind: "delete-document" })).toBe(true);
    const ops = sent().filter(by("op"));
    expect(ops.map((n) => (n.req.kind === "op" ? n.req.route : null))).toEqual(["docs.delete"]);
    await settle();
    // Deleted cleanly: gone from storage, no error, no lock (the document, with no draft left, is let go).
    expect([head("learnings/note.md"), s.doc(k)?.opError ?? null, s.doc(k)?.lock ?? null]).toEqual([null, null, null]);

    // Control: a docs/ single file (restructure) deletes as before.
    const a = await open({ id: "doc_alpha" });
    expect(s.doc(a)!.can).toEqual({ edit: true, restructure: true });
    expect("opId" in s.startOp(a, { kind: "delete-document" })).toBe(true);
    await settle();
    expect(head("docs/alpha.md")).toBeNull();

    // Control: a multi-page document without restructure is refused, nothing sent.
    const p = await open({ id: "doc_plan" });
    s.doc(p)!.can = { edit: true, restructure: false };
    expect(s.startOp(p, { kind: "delete-document" })).toEqual({ refused: "You may not change this document's pages." });
    expect(sent().filter(by("op"))).toEqual([]);
    expect(head("docs/plan/index.md")).not.toBeNull();
  });
});

// Keep the type import used (the scene helpers return Drafts).
export type { Draft };
void DocSession;
