// docs.log and docs.diff on a restricted folder that was deleted: the folder's name without its trailing slash is not
// matched by the `docs/vault/` rule and is no tree at HEAD, yet its history holds every restricted file it had. A
// partial reader asks for one file that was never a folder; anything else is a full reader's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let get: (path: string) => Promise<{ status: number; text: string }>;
const SECRET = "SECRET-VAULT-9K";
let held: string; // the revision where docs/vault/plan.md still exists

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const claude = env.actor("claude");
  const app = buildApp(env.ctx);
  const token = await createSession(env.ctx, claude.memberId, "cli");
  get = async (path) => {
    const res = await app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}` } }));
    return { status: res.status, text: await res.text() };
  };
  const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `paths:\n  "workspace:docs/vault/": { grants: { read: [member:ada] } }\n  "workspace:docs/box.md/": { grants: { read: [member:ada] } }\n` }, "rules");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await content.writeBatch(env.ctx, ada, { files: {
    "docs/vault/plan.md": { text: `# Plan\n\n${SECRET} salary bands\n`, base: null },
    "docs/open.md": { text: "# Open\n\nAnyone reads this.\n", base: null },
  } });
  const repo = await content.workspace(env.ctx);
  held = `r${await repo.revOf(await repo.head())}`;
  await content.deleteDoc(env.ctx, ada, "docs/vault/plan.md");
});
afterAll(() => env.close());

describe("a deleted restricted folder's history", () => {
  test("docs.log of the folder name is refused to a member who may not read it", async () => {
    for (const q of ["path=docs/vault", "path=docs/vault&document=1"]) {
      const r = await get(`/v1/docs/log?${q}`);
      expect(r.status).toBe(403);
      expect(r.text).not.toContain("plan.md");
    }
  });

  test("docs.diff of the folder name is refused and never shows its files", async () => {
    const r = await get(`/v1/docs/diff?path=docs/vault&from=r1&to=${held}`);
    expect(r.status).toBe(403);
    expect(r.text).not.toContain(SECRET);
  });

  test("the deleted file itself stays hidden", async () => {
    expect((await get("/v1/docs/log?path=docs/vault/plan.md")).status).toBe(404);
    expect((await get(`/v1/docs/diff?path=docs/vault/plan.md&from=r1&to=${held}`)).status).toBe(404);
  });

  test("a readable file's history still answers, and an installation admin still reads the folder's", async () => {
    const r = await get("/v1/docs/log?path=docs/open.md");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toHaveLength(1);
    await content.mayReadHistory(env.ctx, ada, "docs/vault");
    expect(await (await content.workspace(env.ctx)).diff("docs/vault", "r1", held)).toContain(SECRET);
  });

  test("a path that is a file now but was a restricted folder earlier is still refused", async () => {
    await content.writeBatch(env.ctx, ada, { files: { "docs/box.md/x.md": { text: `${SECRET}\n`, base: null } } });
    await content.deleteDoc(env.ctx, ada, "docs/box.md/x.md");
    await content.writeBatch(env.ctx, ada, { files: { "docs/box.md": { text: "# Now a file\n", base: null } } });
    const r = await get("/v1/docs/log?path=docs/box.md");
    expect(r.status).toBe(403);
    expect(r.text).not.toContain("x.md");
    expect((await get(`/v1/docs/diff?path=docs/box.md&from=r1&to=${held}`)).status).toBe(403);
  });
});
