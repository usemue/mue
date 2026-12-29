// A draft based on the revision its files were read at (`base_rev`): an edit merged since to a file it touches makes
// the merge answer 409 draft_conflict instead of being overwritten. The flow canvas's A/B test saves rely on it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: string;
let adaToken: string;
const A = "channels/dbx/channel.yaml";
const B = "channels/dby/channel.yaml";

async function call(path: string, token: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
}
const read = async (path: string) => (await call(`/v1/config/file?path=${encodeURIComponent(path)}`, adaToken)).json as { rev: string; text: string };
const draft = (files: Record<string, string>, baseRev?: string) => call("/v1/config/drafts", adaToken, { files, title: "from an earlier read", ...(baseRev ? { base_rev: baseRev } : {}) });
const merge = (d: Record<string, any>) => call(`/v1/config/drafts/${d["id"]}/merge`, adaToken, { expected_version: d["version"], diff_hash: d["diff_hash"] });
async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada, files, "meanwhile");
  await mergeDraft(env.ctx, { memberId: ada, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada").memberId;
  adaToken = await (async () => {
    const t = await issueTicket(env.ctx, "cli-login", ada, null);
    const res = await app.fetch(new Request("http://test/v1/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: t }) }));
    return (JSON.parse(await res.text()) as { token: string }).token;
  })();
  await apply({ [A]: "schema: 1\nid: ch_dbx\ntitle: X\n", [B]: "schema: 1\nid: ch_dby\ntitle: Y\n" });
});
afterAll(() => env.close());

test("an edit merged between the read and the draft is a conflict at merge, never overwritten", async () => {
  const r1 = await read(A);
  await apply({ [A]: r1.text.replace("title: X", "title: X, theirs") });
  const d = await draft({ [A]: r1.text.replace("title: X", "title: X, mine") }, r1.rev);
  expect(d.status).toBeLessThan(300);
  expect(d.json["base_rev"]).toBe(r1.rev);
  const m = await merge(d.json);
  expect([m.status, m.json["code"]]).toEqual([409, "draft_conflict"]);
  expect((await active(env.ctx)).files[A]).toContain("title: X, theirs");
});

test("a draft from an earlier read merges when nothing it touches changed since", async () => {
  const r1 = await read(B);
  await apply({ [A]: (await read(A)).text.replace(/title: .*/, "title: X again") });
  const d = await draft({ [B]: r1.text.replace("title: Y", "title: Y, mine") }, r1.rev);
  expect((await merge(d.json)).status).toBeLessThan(300);
  const files = (await active(env.ctx)).files;
  expect([files[A], files[B]]).toEqual(["schema: 1\nid: ch_dbx\ntitle: X again\n", "schema: 1\nid: ch_dby\ntitle: Y, mine\n"]);
});

test("base_rev names a revision at or before the active one", async () => {
  const r = await draft({ [B]: "schema: 1\nid: ch_dby\ntitle: Z\n" }, "cf_nope");
  expect([r.status, r.json["code"]]).toEqual([422, "bad_base_rev"]);
});
