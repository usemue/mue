// The Docs session's store (src/web/doc-session-store.ts) with its real timers, over a stubbed fetch: PR #261 fix round
// 1, F8 (QA-261-04). A save whose outcome is unknown and whose receipt cannot be read waits for the next edit or Mod-S:
// the autosave never asks again by itself (I3, one write lane per file).
import { afterAll, expect, mock, test } from "bun:test";

const calls: string[] = [];
const doc = { path: "docs/f8.md", folder: null, rev: 1, id: "doc_f8", title: "F8", tags: [], text: "---\nid: doc_f8\ntitle: F8\n---\nBody.\n", pages: [], can: { edit: true, restructure: true } };
// Stubbed for this file only: put back after it, for the files bun runs in the same process.
const real = { fetch: globalThis.fetch, location: (globalThis as { location?: unknown }).location };
afterAll(() => Object.assign(globalThis, real));
/** F7: a plain file named index.md (no `pages:`): a single-file document, not a folder's. */
const plainIndex = { ...doc, path: "docs/f7/index.md", id: "doc_f7", text: "---\nid: doc_f7\ntitle: Plain\n---\nBody.\n" };
Object.assign(globalThis, {
  location: new URL("http://test/"),
  fetch: async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${u.pathname}`);
    if (u.pathname === "/v1/docs/document") return new Response(JSON.stringify(u.searchParams.get("id") === "doc_f7" ? plainIndex : doc), { status: 200 });
    // Every write and every receipt read: the server is down.
    return new Response(JSON.stringify({ title: "unavailable" }), { status: 503 });
  },
});
// The router's server build delegates DOM events when it loads; the store needs none of it (the Shell owns the guard).
void mock.module("@solidjs/router", () => ({ useBeforeLeave: () => {}, useLocation: () => ({}) }));
const { docKeyOfUrl, session, AUTOSAVE } = await import("../src/web/doc-session-store.ts");
AUTOSAVE.ms = 100;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) return false; await wait(20); } return true; };
const count = (what: string) => calls.filter((c) => c === what).length;

test("F8 / QA-261-04: a 503 save whose receipts all answer 503 is one write and one receipt read until the next edit or Mod-S", async () => {
  const k = session.open({ id: "doc_f8" });
  expect(await until(() => !!session.draftFor(k, "f8.md"))).toBe(true);
  const d = session.draftFor(k, "f8.md")!;
  session.edit(d.key, d.text.replace("Body.", "Body, edited."));
  // The autosave sends it; the answer is a 503 (unknown), and the receipt asked for it is a 503 too.
  expect(await until(() => d.receiptError !== null, AUTOSAVE.ms + 3_000)).toBe(true);
  // Three autosave intervals more: nothing is sent by itself.
  await wait(AUTOSAVE.ms * 3 + 200);
  expect([count("PUT /v1/docs/file"), count("GET /v1/docs/receipt")]).toEqual([1, 1]);
  // The next edit asks the receipt again (once).
  session.edit(d.key, d.text.replace("Body, edited.", "Body, edited again."));
  expect(await until(() => count("GET /v1/docs/receipt") === 2)).toBe(true);
  await wait(AUTOSAVE.ms * 3 + 200);
  expect([count("PUT /v1/docs/file"), count("GET /v1/docs/receipt")]).toEqual([1, 2]);
  // Mod-S asks it again too.
  session.requestSave(d.key, true);
  expect(await until(() => count("GET /v1/docs/receipt") === 3)).toBe(true);
}, 30_000);

test("F7 / QA-261-03: a plain docs/x/index.md is not the document a link to /docs?path=docs/x opens", async () => {
  const k = session.open({ id: "doc_f7" });
  expect(await until(() => !!session.doc(k)?.loaded)).toBe(true);
  expect(docKeyOfUrl(new URL("http://test/docs?path=docs/f7"))).toBe("path:docs/f7");
  // Its own path still names it.
  expect(docKeyOfUrl(new URL("http://test/docs?path=docs/f7/index.md"))).toBe(session.doc(k)!.key);
});
