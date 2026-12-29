// The web's one way to save configuration from a form (src/web/save-draft.ts), over the real routes: what it cannot
// merge or propose it closes, so a refused save leaves no draft open.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createSession } from "../src/server/auth.ts";
import { createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { api, ApiError } from "../src/web/api.ts";
import { saveDraft } from "../src/web/save-draft.ts";

let env: TestEnv;
/** Answers a route's calls itself, by the end of the path. */
let refuse: Record<string, number> = {};
// Stubbed for this file only: put back after it, for the files bun runs in the same process.
const real = { fetch: globalThis.fetch, location: (globalThis as { location?: unknown }).location };
beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  const app = buildApp(env.ctx), token = await createSession(env.ctx, env.actor("ada").memberId, "browser");
  Object.assign(globalThis, {
    location: new URL("http://test/"),
    fetch: async (url: URL, init: RequestInit) => {
      const status = refuse[url.pathname.split("/").at(-1)!];
      if (status) return new Response(JSON.stringify({ title: "refused" }), { status });
      return app.fetch(new Request(url, { method: init.method!, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }, ...(init.body ? { body: init.body } : {}) }));
    },
  });
});
afterAll(async () => {
  Object.assign(globalThis, real);
  await env.close();
});

const open = async () => (await api<{ title: string }[]>("config.drafts.list")).map((d) => d.title);
const rev = async () => (await api<{ rev: string }>("config.get")).rev;
const status = (p: Promise<unknown>) => p.then(() => 0, (e) => (e instanceof ApiError ? e.status : String(e)));

test("a merge is saved with its warnings; a proposal stays open", async () => {
  expect(await saveDraft({ "secrets.yaml": "a: {}\n" }, { title: "merged", merge: true, base: await rev() })).toEqual({ status: "saved", warnings: expect.any(Array) });
  expect(await open()).toEqual([]);
  expect(await saveDraft({ "secrets.yaml": "a: {}\nb: {}\n" }, { title: "proposed", merge: false })).toEqual({ status: "proposed", warnings: [] });
  expect(await open()).toEqual(["proposed"]);
});

test("a merge refused with 409 leaves no open draft; one refused with 403 is proposed, and closed if it cannot be", async () => {
  const before = await open(), base = await rev(), ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, { "secrets.yaml": "a: {}\ntheirs: {}\n" }, "meanwhile");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  expect(await status(saveDraft({ "secrets.yaml": "a: {}\nmine: {}\n" }, { title: "late", merge: true, base }))).toBe(409);
  expect(await open()).toEqual(before);
  refuse = { merge: 403, propose: 503 };
  expect(await status(saveDraft({ "secrets.yaml": "a: {}\n" }, { title: "neither", merge: true }))).toBe(503);
  expect(await open()).toEqual(before);
  refuse = { merge: 403 };
  expect((await saveDraft({ "secrets.yaml": "a: {}\n" }, { title: "not mine to merge", merge: true })).status).toBe("proposed");
  expect((await open()).sort()).toEqual([...before, "not mine to merge"].sort());
  refuse = {};
});
