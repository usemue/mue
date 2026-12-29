// PR #261 fix round 3 (sec-content-promoted-edit-authority): a write that unlists a page from its document's index.md
// makes that page a document of its own, and the same commit gives it an ID (identifyPromoted, the writer's
// `finalize`). That commit is the writer's, so the writer must be allowed to edit every file in it, not only the files
// the request named: a manifest PUT, a manifest-only batch, or a manifest DELETE that would write a page the writer
// cannot edit is refused, and nothing is written. Every test is an authenticated HTTP call as claude.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import { parseDoc } from "../src/domain/doc-pages.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
type Http = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: Record<string, any>; text: string }>;
let asClaude: Http;

const fm = (meta: string, body = "") => `---\n${meta}\n---\n${body}`;
const repo = () => content.workspace(env.ctx);
const manifest = (d: string, pages: string[]) => fm(`id: doc_promo${d.replace(/-/g, "")}\ntitle: ${d}\npages:\n${pages.map((p) => `  - file: ${p}`).join("\n")}`);

/** Each case is a document under docs/promo/ with an open page and page.md; in the "-locked" ones only ada edits page.md. */
const CASES = ["put", "batch", "delete"];
const DOCS = CASES.flatMap((c) => [`${c}-locked`, `${c}-allowed`]);

/** What Git and the index hold for a document's files: a refused write leaves all of it as it was. */
async function stored(d: string) {
  const r = await repo();
  const files = [`docs/promo/${d}/index.md`, `docs/promo/${d}/open.md`, `docs/promo/${d}/page.md`];
  const rows = await env.ctx.sql<{ path: string; doc_id: string | null; document: string | null }[]>`
    select path, doc_id, document from doc_index where repo = ${r.name} and path = any(${files}) order by path`;
  return { head: await r.head(), files: await Promise.all(files.map((f) => r.read(f))), rows: rows.map((x) => ({ ...x })) };
}
const pageId = async (d: string) => parseDoc(`docs/promo/${d}/page.md`, (await (await repo()).read(`docs/promo/${d}/page.md`))!).id;

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  const claude = env.actor("claude");
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, claude.memberId, "cli");
  asClaude = async (method, path, body) => {
    const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Record<string, any>, text };
  };
  for (const d of DOCS) {
    await content.writeBatch(env.ctx, ada, { files: {
      [`docs/promo/${d}/index.md`]: { text: manifest(d, ["open.md", "page.md"]), base: null },
      [`docs/promo/${d}/open.md`]: { text: fm("title: Open", "Anyone edits this.\n"), base: null },
      [`docs/promo/${d}/page.md`]: { text: fm("title: Page", "Only ada edits this where it is locked.\n"), base: null },
    } });
  }
  const rules = CASES.map((c) => `  "workspace:docs/promo/${c}-locked/page.md": { grants: { edit: [member:ada] } }`);
  const draft = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n${rules.join("\n")}\n` }, "rules");
  await mergeDraft(env.ctx, ada, draft.id, draft.version, draft.diff_hash);
});
afterAll(() => env.close());

/** Each verb, as claude, unlisting page.md from document `d`. */
const VERBS: Record<string, (d: string) => ReturnType<Http>> = {
  put: (d) => asClaude("PUT", "/v1/docs/file", { path: `docs/promo/${d}/index.md`, text: manifest(d, ["open.md"]), base_rev: "HEAD" }),
  // A concrete SHA base (not "HEAD", not null): the batch path that resolves and rebases the file.
  batch: async (d) => asClaude("POST", "/v1/docs/batch", { files: { [`docs/promo/${d}/index.md`]: { text: manifest(d, ["open.md"]), base: await (await repo()).head() } } }),
  delete: (d) => asClaude("DELETE", `/v1/docs/file?path=${encodeURIComponent(`docs/promo/${d}/index.md`)}`),
};

describe("a write that makes a page a document is refused when the writer may not edit that page", () => {
  for (const verb of CASES) {
    test(`${verb}: unlisting a page claude reads but may not edit is refused, and nothing is written`, async () => {
      const d = `${verb}-locked`;
      // Claude reads the page, and editing it directly is refused: the same right the manifest write needs.
      expect((await asClaude("GET", `/v1/docs/file?path=docs/promo/${d}/page.md`)).status).toBe(200);
      expect((await asClaude("PUT", "/v1/docs/file", { path: `docs/promo/${d}/page.md`, text: fm("title: Page", "claude\n"), base_rev: "HEAD" })).status).toBe(403);
      const before = await stored(d);
      const r = await VERBS[verb]!(d);
      expect([r.status, r.json["code"]]).toEqual([403, "forbidden"]);
      expect(await stored(d)).toEqual(before);
      expect(await pageId(d)).toBeNull();
    });

    test(`${verb}: the same write where claude may edit the page succeeds, and the page gets its ID`, async () => {
      const d = `${verb}-allowed`;
      const r = await VERBS[verb]!(d);
      expect(r.status).toBe(200);
      const id = await pageId(d);
      expect(id).toMatch(/^doc_/);
      const [row] = await env.ctx.sql<{ doc_id: string | null; document: string | null }[]>`
        select doc_id, document from doc_index where repo = ${(await repo()).name} and path = ${`docs/promo/${d}/page.md`}`;
      expect({ ...row }).toEqual({ doc_id: id, document: null });
    });
  }
});
