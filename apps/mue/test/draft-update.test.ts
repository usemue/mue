// Editing an open draft over HTTP (`PATCH /v1/config/drafts/:id`, the CLI's draft-update and the web's "Edit draft"):
// only its author, at the version they read; the change is merged into the draft's files and validated like a create.
// `config.drafts.get` says whether the viewer may (`can.edit`), by the same rule.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { issueTicket } from "../src/server/auth.ts";
import { active } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: string;
let claude: string;
const IMPL = "channels/dev/implement/channel.yaml";
const NOTE = "ops/draft-update-note.md";

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
}
async function login(handle: string) {
  const t = await issueTicket(env.ctx, "cli-login", env.snap.byHandle.get(handle)!, null);
  return (await call("POST", "/v1/auth/exchange", "", { ticket: t })).json["token"] as string;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = await login("ada");
  claude = await login("claude");
});
afterAll(() => env.close());

test("the author edits an open draft at the version they read; others may not", async () => {
  const impl = (await active(env.ctx)).files[IMPL]!;
  const first = impl.replace(/title: .*/, "title: Implement, first try");
  const created = await call("POST", "/v1/config/drafts", claude, { files: { [IMPL]: first }, title: "Rename implement" });
  expect(created.status).toBe(200);
  const d = created.json;

  // The author may edit; an admin who is not the author may read the draft but not edit it.
  expect((await call("GET", `/v1/config/drafts/${d["id"]}`, claude)).json["can"]).toEqual({ edit: true });
  expect((await call("GET", `/v1/config/drafts/${d["id"]}`, ada)).json["can"]).toEqual({ edit: false });
  const theirs = await call("PATCH", `/v1/config/drafts/${d["id"]}`, ada, { version: d["version"], files: { [IMPL]: impl } });
  expect([theirs.status, theirs.json["code"]]).toEqual([403, "forbidden"]);

  // The author's edit replaces that file's text, adds a new one, and bumps the version and hash.
  const second = impl.replace(/title: .*/, "title: Implement, second try");
  const up = await call("PATCH", `/v1/config/drafts/${d["id"]}`, claude, { version: d["version"], files: { [IMPL]: second, [NOTE]: "hello\n" } });
  expect(up.status).toBe(200);
  expect(up.json["version"]).toBe(Number(d["version"]) + 1);
  expect(up.json["diff_hash"]).not.toBe(d["diff_hash"]);
  const shown = (await call("GET", `/v1/config/drafts/${d["id"]}`, claude)).json;
  expect(shown["diff"].map((x: any) => [x.path, x.after]).sort()).toEqual([[IMPL, second], [NOTE, "hello\n"]]);

  // An edit at the version read before is refused, and so is a change the validator refuses.
  const stale = await call("PATCH", `/v1/config/drafts/${d["id"]}`, claude, { version: d["version"], files: { [NOTE]: "again\n" } });
  expect([stale.status, stale.json["code"]]).toEqual([409, "draft_changed"]);
  const broken = await call("PATCH", `/v1/config/drafts/${d["id"]}`, claude, { version: up.json["version"], files: { [IMPL]: "schema: 1\nid: [\n" } });
  expect(broken.status).toBe(422);
  expect((await call("GET", `/v1/config/drafts/${d["id"]}`, claude)).json["version"]).toBe(up.json["version"]);

  // A closed draft is no longer editable, by flag or by route.
  expect((await call("POST", `/v1/config/drafts/${d["id"]}/close`, claude, {})).status).toBe(200);
  expect((await call("GET", `/v1/config/drafts/${d["id"]}`, claude)).json["can"]).toEqual({ edit: false });
  const closed = await call("PATCH", `/v1/config/drafts/${d["id"]}`, claude, { version: up.json["version"], files: { [NOTE]: "late\n" } });
  expect([closed.status, closed.json["code"]]).toEqual([409, "draft_changed"]);
});
