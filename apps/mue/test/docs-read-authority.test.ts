// PR #261 fix round 1, group S: hidden = missing (ADR 0015, invariant 17) on the Docs verbs' outputs. A page or path a
// client names, or a save binding reaches, is checked against the caller's current read before anything reads it; a
// refusal's decision stays as it was, and its explanation names only what the caller may read now (learning
// 2026-11-24 "Security diagnostics"). Every test is an authenticated HTTP call as claude, who may not read the secrets.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { makeCtx } from "../src/server/context.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let claude: Actor;
type Http = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, any>; text: string }>;
let asClaude: Http;

const fm = (meta: string, body = "") => `---\n${meta}\n---\n${body}`;
const repo = () => content.workspace(env.ctx);
const rev = async () => `r${await (await repo()).revOf(await (await repo()).head())}`;
/** Every byte, title, path and ID that only ada may read. */
const SECRET = "SECRET-7Q";
const hides = (text: string, ...also: string[]) => {
  for (const s of [SECRET, ...also]) expect(text).not.toContain(s);
};

/** The documents under docs/sec/: each has an open page claude reads and a pay.md page hidden from claude. */
const DOCS = ["restore-stale", "restore-absent", "rename-title", "rename-invalid", "rename-annotated", "shared"];
const RULES = [
  ...DOCS.map((d) => `  "workspace:docs/sec/${d}/pay.md": { grants: { read: [member:ada] } }`),
  `  "workspace:docs/sec/vault/": { grants: { read: [member:ada] } }`,
];
async function setRules(lines: string[]) {
  const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n${lines.join("\n")}\n` }, "rules");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}
const ids = new Map<string, string>();

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, claude.memberId, "cli");
  asClaude = async (method, path, body) => {
    const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Record<string, any>, text };
  };
  for (const d of DOCS) {
    const id = `doc_sec${d.replace(/-/g, "")}`;
    ids.set(d, id);
    await content.writeBatch(env.ctx, ada, { files: {
      [`docs/sec/${d}/index.md`]: { text: fm(`id: ${id}\ntitle: ${d}\npages:\n  - file: open.md\n  - file: pay.md`), base: null },
      [`docs/sec/${d}/open.md`]: { text: fm("title: Open", "Anyone reads this.\n"), base: null },
    } });
  }
  await setRules(RULES);
});
afterAll(() => env.close());

/** Ada adds the hidden page after `before`, so a revision exists where it was not there yet. */
async function addPay(d: string, text = fm("title: Pay", `${SECRET} salary bands\n`)) {
  const index = `docs/sec/${d}/index.md`;
  await content.writeBatch(env.ctx, ada, { files: { [`docs/sec/${d}/pay.md`]: { text, base: null } } });
  return index;
}

describe("F1: restore and rename of a hidden page answer as for a missing one", () => {
  test("restore with a stale base never answers the hidden page's current bytes", async () => {
    await addPay("restore-stale");
    const r0 = await rev();
    await content.writeDoc(env.ctx, ada, { path: "docs/sec/restore-stale/pay.md", text: fm("title: Pay", `${SECRET} bands, raised\n`), base_rev: "HEAD" });
    const r = await asClaude("POST", "/v1/docs/restore", { id: ids.get("restore-stale"), file: "pay.md", rev: r0, bases: { "pay.md": r0 } });
    expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
    hides(r.text, "raised", "salary", "pay.md");
  });

  test("restore at a revision where the hidden page did not exist says nothing about whether it existed", async () => {
    const before = await rev();
    await addPay("restore-absent");
    const after = await rev();
    const absent = await asClaude("POST", "/v1/docs/restore", { id: ids.get("restore-absent"), file: "pay.md", rev: before, bases: { "pay.md": after } });
    const present = await asClaude("POST", "/v1/docs/restore", { id: ids.get("restore-absent"), file: "pay.md", rev: after, bases: { "pay.md": after } });
    expect([absent.status, absent.json["code"]]).toEqual([404, "not_found"]);
    // The same answer either way: the reader learns nothing from which revision they name.
    expect(absent.json).toEqual(present.json);
    hides(absent.text, "pay.md", before);
  });

  test("a verb named by the hidden page's path is not found: whose page it is, the reader does not learn", async () => {
    const now = await rev();
    const r = await asClaude("POST", "/v1/docs/restore", { path: "docs/sec/restore-stale/pay.md", rev: now, bases: { "open.md": now } });
    expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
    hides(r.text, "restore-stale/index.md", "Open");
  });

  test("rename with a base, after ada changed the hidden page's title, never answers that title", async () => {
    await addPay("rename-title");
    const r0 = await rev();
    await content.writeDoc(env.ctx, ada, { path: "docs/sec/rename-title/pay.md", text: fm(`title: Pay ${SECRET}`, "bands\n"), base_rev: "HEAD" });
    const r = await asClaude("POST", "/v1/docs/pages", { id: ids.get("rename-title"), base_rev: r0, op: { kind: "rename", file: "pay.md", title: "Renamed" } });
    expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
    hides(r.text, "pay.md");
    expect((await (await repo()).read("docs/sec/rename-title/pay.md"))).toContain(`title: Pay ${SECRET}`);
  });

  test("rename with no base on the hidden page's invalid front matter: not found, not front_matter_invalid", async () => {
    await addPay("rename-invalid", `---\ntitle: [${SECRET}\n---\nbands\n`);
    const r = await asClaude("POST", "/v1/docs/pages", { id: ids.get("rename-invalid"), op: { kind: "rename", file: "pay.md", title: "Renamed" } });
    expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
    hides(r.text, "pay.md");
  });

  test("rename with no base on the hidden page's annotated front matter: not found, not front_matter_annotated", async () => {
    await addPay("rename-annotated", fm(`title: Pay # ${SECRET}`, "bands\n"));
    const r = await asClaude("POST", "/v1/docs/pages", { id: ids.get("rename-annotated"), op: { kind: "rename", file: "pay.md", title: "Renamed" } });
    expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
    hides(r.text, "pay.md");
  });
});

describe("F2: a bound save to a document moved where the writer cannot read", () => {
  async function moved(name: string, to: string) {
    const id = `doc_mv${name.replace(/-/g, "")}`;
    await content.writeBatch(env.ctx, ada, { files: {
      [`docs/sec/${name}/index.md`]: { text: fm(`id: ${id}\ntitle: Moving\npages:\n  - file: one.md`), base: null },
      [`docs/sec/${name}/one.md`]: { text: fm("title: One", "Start.\n"), base: null },
    } });
    const r0 = await rev();
    // Ada moves the folder in one commit, its ID kept, then appends a secret there.
    const r = await repo();
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of await r.list(`docs/sec/${name}/`)) {
      files[p] = { text: null, base: r0 };
      files[`${to}/${p.slice(`docs/sec/${name}/`.length)}`] = { text: (await r.read(p))!, base: null };
    }
    await content.writeBatch(env.ctx, ada, { files });
    await content.writeDoc(env.ctx, ada, { path: `${to}/one.md`, text: fm("title: One", `Start.\n${SECRET} appended\n`), base_rev: "HEAD" });
    const save = await asClaude("PUT", "/v1/docs/file", { path: `docs/sec/${name}/one.md`, text: fm("title: One", "Start, edited.\n"), base_rev: r0, doc_id: id, file: "one.md", write_id: `w-${name}` });
    return { save, id };
  }

  test("moved into a hidden folder: still refused, with no moved_to, path, ID or text", async () => {
    const { save, id } = await moved("mv-hidden", "docs/sec/vault/moved");
    expect(save.status).toBe(409);
    expect(save.json["code"]).toBe("page_deleted");
    expect(save.json["moved_to"]).toBeUndefined();
    hides(save.text, "vault", "appended");
    // The ID claude sent is not echoed as a destination.
    expect(JSON.stringify(save.json).split(id).length - 1).toBe(0);
    expect(await (await repo()).read("docs/sec/vault/moved/one.md")).toContain(`${SECRET} appended`);
  });

  test("moved to a folder the writer reads: today's target_moved answer, with the destination", async () => {
    const { save } = await moved("mv-open", "docs/sec/opened");
    expect([save.status, save.json["code"]]).toEqual([409, "target_moved"]);
    expect(save.json["moved_to"]).toMatchObject({ path: "docs/sec/opened/one.md", file: "one.md" });
    expect(save.json["moved_to"]["text"]).toContain(`${SECRET} appended`);
  });
});

describe("F3: a receipt is returned only while its writer may still read the file", () => {
  test("after a path rule revokes the writer's read: GET /v1/docs/receipt and every replaying verb answer no stored bytes", async () => {
    const path = "docs/sec/receipt.md";
    const w = await asClaude("PUT", "/v1/docs/file", { path, text: `${SECRET} draft\n`, write_id: "w-rcpt-table" });
    expect(w.status).toBe(200);
    // A second write whose receipt row was lost: the commit fallback rebuilds it.
    const w2 = await asClaude("PUT", "/v1/docs/file", { path, text: `${SECRET} draft two\n`, base_rev: "HEAD", write_id: "w-rcpt-commit" });
    expect(w2.status).toBe(200);
    await env.sql`delete from doc_writes where write_id = 'w-rcpt-commit'`;
    await setRules([...RULES, `  "workspace:${path}": { grants: { read: [member:ada] } }`]);
    try {
      for (const id of ["w-rcpt-table", "w-rcpt-commit"]) {
        const r = await asClaude("GET", `/v1/docs/receipt?write_id=${id}`);
        expect([r.status, r.json["code"]]).toEqual([404, "not_found"]);
        hides(r.text, "receipt.md", "draft");
        // A replaying verb, named at a document claude reads, with the same write_id.
        const meta = await asClaude("POST", "/v1/docs/meta", { path: "docs/sec/shared/index.md", title: "Shared", write_id: id });
        expect([meta.status, meta.json["code"]]).toEqual([404, "not_found"]);
        hides(meta.text, "receipt.md", "draft");
        const rename = await asClaude("POST", "/v1/docs/pages", { id: ids.get("shared"), op: { kind: "rename", file: "open.md", title: "Open" }, write_id: id });
        expect([rename.status, rename.json["code"]]).toEqual([404, "not_found"]);
        hides(rename.text, "receipt.md", "draft");
        const put = await asClaude("PUT", "/v1/docs/file", { path: "docs/sec/shared/open.md", text: "x\n", base_rev: "HEAD", write_id: id });
        expect([put.status, put.json["code"]]).toEqual([404, "not_found"]);
        hides(put.text, "receipt.md", "draft");
      }
    } finally {
      await setRules(RULES);
    }
  });

  test("the commit fallback matches its writer by member ID, not handle, and only within the receipts' 7 days", async () => {
    // A commit by handle only (a seed, a sync from before v2): no member wrote it, so it answers nobody's receipt.
    await (await repo()).write({ "docs/sec/forged.md": "forged\n" }, { handle: "claude", id: null }, "Edit docs/sec/forged.md\n\nMue-Write: w-forged\nMue-Path: docs/sec/forged.md");
    const forged = await asClaude("GET", "/v1/docs/receipt?write_id=w-forged");
    expect([forged.status, forged.json["code"]]).toEqual([404, "not_committed"]);
    // Another member's commit naming claude in its message: its revision's author decides, not the trailer.
    await content.writeBatch(env.ctx, ada, { files: { "docs/sec/forged2.md": { text: "forged\n", base: null } }, message: `Edit\n\nMue-Write: w-forged2\nMue-Path: docs/sec/forged2.md\nMue-Member: ${claude.memberId}` });
    const named = await asClaude("GET", "/v1/docs/receipt?write_id=w-forged2");
    expect([named.status, named.json["code"]]).toEqual([404, "not_committed"]);
    // claude's own write, older than the receipts keep: not answered from its commit either.
    const old = await asClaude("PUT", "/v1/docs/file", { path: "docs/sec/old.md", text: "old\n", write_id: "w-old" });
    expect(old.status).toBe(200);
    await env.sql`delete from doc_writes where write_id = 'w-old'`;
    await env.sql`update repo_revisions set at = now() - interval '8 days' where rev = ${old.json["rev"]}`;
    const stale = await asClaude("GET", "/v1/docs/receipt?write_id=w-old");
    expect([stale.status, stale.json["code"]]).toEqual([404, "not_committed"]);
    // A fresh one still is.
    const fresh = await asClaude("PUT", "/v1/docs/file", { path: "docs/sec/fresh.md", text: "fresh\n", write_id: "w-fresh" });
    await env.sql`delete from doc_writes where write_id = 'w-fresh'`;
    const r = await asClaude("GET", "/v1/docs/receipt?write_id=w-fresh");
    expect([r.status, r.json["path"], r.json["rev"]]).toEqual([200, "docs/sec/fresh.md", fresh.json["rev"]]);
  });
});

describe("F4: a refusal names only the owners and counts the caller may read", () => {
  test("page_shared names no manifest the caller cannot read", async () => {
    // A page of docs/sec/shared/ that a hidden manifest lists too (straight into git: the server refuses to make one).
    const t = (await (await repo()).read("docs/sec/shared/index.md"))!;
    await (await repo()).write({
      "docs/sec/shared/index.md": t.replace("  - file: pay.md", "  - file: pay.md\n  - file: sub/x.md"),
      "docs/sec/shared/sub/x.md": fm("title: X"),
      "docs/sec/shared/sub/index.md": fm("id: doc_hiddenowner\ntitle: Hidden owner\npages:\n  - file: x.md"),
    }, { handle: "ada", id: null }, "Raw write");
    await setRules([...RULES, `  "workspace:docs/sec/shared/sub/index.md": { grants: { read: [member:ada] } }`]);
    try {
      const now = await rev();
      const r = await asClaude("POST", "/v1/docs/pages", { id: ids.get("shared"), op: { kind: "delete", file: "sub/x.md" }, bases: { "sub/x.md": now }, seen: { "sub/x.md": now } });
      expect([r.status, r.json["code"]]).toEqual([409, "page_shared"]);
      expect(r.json["owners"]).toEqual(["docs/sec/shared/index.md"]);
      hides(r.text, "sub/index.md", "Hidden owner");
    } finally {
      await setRules(RULES);
    }
  });

  test("doc_id_ambiguous counts and names only the holders the caller reads", async () => {
    await (await repo()).write({ "notes/twin-open.md": fm("id: doc_twinsec\ntitle: Twin"), "notes/twin-hidden.md": fm("id: doc_twinsec\ntitle: Twin") }, { handle: "ada", id: null }, "Raw write");
    // A restart's reindex puts both in the projection, as after a sync from before v2.
    await content.workspace(makeCtx(env.sql, env.ctx.dataDir, "http://test"));
    await setRules([...RULES, `  "workspace:notes/twin-hidden.md": { grants: { read: [member:ada] } }`]);
    try {
      const r = await asClaude("POST", "/v1/docs/meta", { id: "doc_twinsec", add_tags: ["x"] });
      expect([r.status, r.json["code"]]).toEqual([409, "doc_id_ambiguous"]);
      expect(r.json["paths"]).toEqual(["notes/twin-open.md"]);
      hides(r.text, "twin-hidden", "two files");
    } finally {
      await setRules(RULES);
    }
  });
});

// PR #261 fix round 2, #2 and #3: the ordinary writes (PUT /v1/docs/file, POST /v1/docs/batch) refuse as before, and
// name the other owner, or the retired document's last path, only when the writer reads it now.
describe("round 2: page_shared and doc_id_retired on PUT and batch name only what the writer reads", () => {
  const OWN = "docs/sec/own2";
  const hideOwner = `  "workspace:${OWN}/private/index.md": { grants: { read: [member:ada] } }`;
  const write = async (via: "put" | "batch", path: string, text: string, base: string | null) =>
    via === "put" ? asClaude("PUT", "/v1/docs/file", { path, text, base_rev: base }) : asClaude("POST", "/v1/docs/batch", { files: { [path]: { text, base } } });

  beforeAll(async () => {
    // A parent document claude edits, and a nested one (its index.md hidden below) whose page claude reads.
    await content.writeBatch(env.ctx, ada, { files: {
      [`${OWN}/index.md`]: { text: fm("id: doc_secown2\ntitle: Parent\npages:\n  - file: open.md"), base: null },
      [`${OWN}/open.md`]: { text: fm("title: Open", "Anyone.\n"), base: null },
      [`${OWN}/private/index.md`]: { text: fm(`id: doc_secown2p\ntitle: ${SECRET} owner\npages:\n  - file: page.md`), base: null },
      [`${OWN}/private/page.md`]: { text: fm("title: Page", "Shown to all.\n"), base: null },
    } });
    // Two deleted documents: one where claude cannot read (vault), one where claude can.
    await content.writeDoc(env.ctx, ada, { path: `docs/sec/vault/retired-${SECRET}.md`, text: fm("id: doc_secretiredh\ntitle: Gone") });
    await content.deleteDoc(env.ctx, ada, `docs/sec/vault/retired-${SECRET}.md`);
    await content.writeDoc(env.ctx, ada, { path: "docs/sec/retired-open.md", text: fm("id: doc_secretiredo\ntitle: Gone") });
    await content.deleteDoc(env.ctx, ada, "docs/sec/retired-open.md");
  });

  for (const via of ["put", "batch"] as const) {
    test(`${via}: page_shared with a hidden owner names only the writer's manifest; a readable owner is named`, async () => {
      const r0 = await rev();
      const before = (await (await repo()).read(`${OWN}/index.md`))!;
      const listed = before.replace("  - file: open.md", "  - file: open.md\n  - file: private/page.md");
      await setRules([...RULES, hideOwner]);
      try {
        const r = await write(via, `${OWN}/index.md`, listed, r0);
        expect([r.status, r.json["code"]]).toEqual([409, "page_shared"]);
        expect(r.json["owners"]).toEqual([`${OWN}/index.md`]);
        hides(r.text, "private/index.md");
      } finally {
        await setRules(RULES);
      }
      // The control: the same write, the owner readable now, names it.
      const r = await write(via, `${OWN}/index.md`, listed, r0);
      expect([r.status, r.json["code"]]).toEqual([409, "page_shared"]);
      expect([...r.json["owners"]].sort()).toEqual([`${OWN}/index.md`, `${OWN}/private/index.md`]);
      expect(r.json["title"]).toContain(`${OWN}/private/index.md`);
      expect(await (await repo()).read(`${OWN}/index.md`)).toBe(before);
    });

    test(`${via}: doc_id_retired over a hidden last path names no path; over a readable one, names it`, async () => {
      const hidden = await write(via, `docs/sec/reuse-h-${via}.md`, fm("id: doc_secretiredh\ntitle: Reuse"), null);
      expect([hidden.status, hidden.json["code"]]).toEqual([409, "doc_id_retired"]);
      expect(hidden.json["was"]).toBeUndefined();
      hides(hidden.text, "vault", "retired-");
      const open = await write(via, `docs/sec/reuse-o-${via}.md`, fm("id: doc_secretiredo\ntitle: Reuse"), null);
      expect([open.status, open.json["code"], open.json["was"]]).toEqual([409, "doc_id_retired", "docs/sec/retired-open.md"]);
      expect(open.json["title"]).toContain("docs/sec/retired-open.md");
      for (const p of [`docs/sec/reuse-h-${via}.md`, `docs/sec/reuse-o-${via}.md`]) expect(await (await repo()).read(p)).toBeNull();
    });
  }
});

test("a hidden file's name with a NUL after it is no other name for it: git and the disk would stop at the NUL", async () => {
  const path = "docs/sec/restore-stale/pay.md", named = `${path}\0`;
  const before = await (await repo()).read(path);
  expect(before).toContain(SECRET);
  for (const [method, url, body] of [
    ["GET", `/v1/docs/file?path=${encodeURIComponent(named)}`, undefined],
    ["GET", `/v1/docs/diff?path=${encodeURIComponent(named)}&from=r1`, undefined],
    ["PUT", "/v1/docs/file", { path: named, text: "Mine now.\n", base_rev: null }],
    ["DELETE", "/v1/docs/file", { path: named }],
  ] as const) {
    const r = await asClaude(method, url, body);
    expect(r.status, `${method} ${url}`).toBeGreaterThanOrEqual(400);
    expect(r.status, `${method} ${url}`).toBeLessThan(500);
    hides(r.text, "salary", "Pay");
  }
  expect(await (await repo()).read(path)).toBe(before);
});
