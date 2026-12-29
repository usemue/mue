// The routing table is admin-read (ADR 0021): it names restricted channels. What members get back from validate,
// drafts, merges, moves and the route explainer names none of it; admins are told it all. Also the move of a routed
// channel, and a pre-routing installation's legacy ops.email.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { contentHash, type Files } from "../src/domain/config.ts";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: string;
let adaToken: string;
let zedToken: string;
let bobToken: string;

const SETUP = "domain: mue.example\nbucket: mue-uploads\ninbound_topic: arn:aws:sns:ca-central-1:123456789012:in\nevents_topic: arn:aws:sns:ca-central-1:123456789012:ev\nconfiguration_set: mue-email\n";
const TABLE = "ops/email/mue.example.yaml";
const SECRET = "channels/hush/channel.yaml";
const SECRET_CH = "schema: 1\nid: ch_hush\ntitle: Hush\naccess:\n  restricted: true\n";
const MVR = "schema: 1\nid: ch_mvr\ntitle: Routed\naccess:\n  grants:\n    admin: [member:bob]\n";
// `hush2` changes nothing: `hush*` takes it to the same restricted channel. A warning, naming both and the channel.
const ROUTES = "routes:\n  - { address: support, channel: general }\n  - { address: hush, channel: hush }\n  - { address: hush2, channel: hush }\n  - { pattern: 'hush*', channel: hush }\n  - { address: moved, channel: mvr }\n";

async function call(method: string, path: string, body: unknown, token: string) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, text: await res.text() };
}
const validate = (files: Record<string, string | null>, token: string) => call("POST", "/v1/config/validate", { files }, token);
const draftAndMerge = async (files: Record<string, string | null>, token: string) => {
  const d = await call("POST", "/v1/config/drafts", { title: "t", files }, token);
  if (d.status !== 200) return d;
  const j = JSON.parse(d.text) as { id: string; version: number; diff_hash: string };
  return call("POST", `/v1/config/drafts/${j.id}/merge`, { expected_version: j.version, diff_hash: j.diff_hash }, token);
};
async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada, files, "setup");
  return mergeDraft(env.ctx, { memberId: ada, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
}
async function token(memberId: string) {
  const t = await issueTicket(env.ctx, "cli-login", memberId, null);
  const res = await app.fetch(new Request("http://test/v1/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: t }) }));
  return (JSON.parse(await res.text()) as { token: string }).token;
}
/** Install a revision as an older Mue would have: no validation of new shapes (a pre-routing installation). */
async function installStored(f: Files) {
  const cur = await active(env.ctx);
  const id = `cf_stored${Math.random().toString(36).slice(2, 10)}`;
  await env.sql`insert into config_revisions (id, parent_id, files, content_hash, actor_id, draft_id) values (${id}, ${cur.rev}, ${env.sql.json(f as never)}, ${contentHash(f)}, ${null}, ${null})`;
  await env.sql`update config_active set revision_id = ${id}`;
  env.ctx.snapshots.clear();
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada").memberId;
  await apply({
    "people/members/zed.yaml": "id: mb_routezed\nname: Zed\nkind: human\nrole: member\n",
    "people/members/bob.yaml": "id: mb_routebob\nname: Bob\nkind: human\nrole: member\n",
    "ops/email.yaml": SETUP,
    [SECRET]: SECRET_CH,
    "channels/mvr/channel.yaml": MVR,
  });
  adaToken = await token(ada);
  zedToken = await token("mb_routezed");
  bobToken = await token("mb_routebob");
});
afterAll(() => env.close());

describe("before the move: channels' own ops.email", () => {
  beforeAll(async () => {
    const f = (await active(env.ctx)).files;
    await installStored({ ...f, [SECRET]: `${SECRET_CH}ops:\n  email: { address: hush }\n`, "channels/general/channel.yaml": `${f["channels/general/channel.yaml"]}ops:\n  email: { address: support }\n` });
  });

  test("a member's own change validates and merges: the bindings it keeps are not refused", async () => {
    const mine = { "people/attention/zed.yaml": "hidden_channels: []\n" };
    expect((await validate(mine, zedToken)).status).toBe(200);
    expect((await draftAndMerge(mine, zedToken)).status).toBe(200);
  });

  test("a refusal that names legacy bindings names only channels the member may read, and still says what to do", async () => {
    // A member's validate of a table (refused anyway: only an admin may write it) lists the bindings it would leave behind.
    const member = await validate({ [TABLE]: "catch_all: general\n" }, zedToken);
    expect(member.status).toBe(422);
    expect(member.text).toContain("channels/general/channel.yaml");
    expect(member.text).not.toMatch(/hush/);
    expect(member.text).toContain("1 problem in configuration you cannot read (channels still bind email addresses with ops.email: an installation admin moves them with mue email move-routes): ask an installation admin");
    // The same through a draft: the verdict is the same, the hidden file still unnamed.
    const draft = await call("POST", "/v1/config/drafts", { title: "t", files: { [TABLE]: "catch_all: general\n" } }, zedToken);
    expect(draft.status).toBe(422);
    expect(draft.text).not.toMatch(/hush/);
    // An admin is told every file.
    const admin = await validate({ [TABLE]: "catch_all: general\n" }, adaToken);
    expect(admin.status).toBe(422);
    expect(JSON.parse(admin.text).invalid).toContainEqual({ path: SECRET, message: expect.stringMatching(/^ops.email moved to/) });
  });

  test("the explainer gives no file for a route to a channel the member cannot read", async () => {
    const r = await call("GET", "/v1/email/route?address=hush", undefined, zedToken);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).route).toEqual({ kind: "exact", match: null, at: null, file: null, channel: null });
    expect(r.text).not.toContain("channels/hush");
    const a = await call("GET", "/v1/email/route?address=hush", undefined, adaToken);
    expect(JSON.parse(a.text).route).toMatchObject({ file: SECRET, channel: "hush" });
  });

  test("an admin moves the bindings into the table", async () => {
    const m = await call("POST", "/v1/email/routes/move", {}, adaToken);
    expect(m.status).toBe(200);
    const j = JSON.parse(m.text) as { draft: string; version: number; diff_hash: string };
    expect((await call("POST", `/v1/config/drafts/${j.draft}/merge`, { expected_version: j.version, diff_hash: j.diff_hash }, adaToken)).status).toBe(200);
    expect((await active(env.ctx)).email!.routes.legacy).toBe(false);
  });
});

describe("the table's warnings name restricted channels: admins only", () => {
  beforeAll(() => apply({ [TABLE]: ROUTES }));

  test("a member's validate of an unrelated file gets no table warning", async () => {
    const r = await validate({ "people/attention/zed.yaml": "hidden_channels: [ch_mvr]\n" }, zedToken);
    expect(r.status).toBe(200);
    expect(r.text).not.toMatch(/hush|routes\[|warnings/);
  });

  test("a member's merge of their attention file gets no table warning", async () => {
    const r = await draftAndMerge({ "people/attention/zed.yaml": "hidden_channels: [general]\n" }, zedToken);
    expect(r.status).toBe(200);
    expect(r.text).not.toMatch(/hush|routes\[|warnings/);
  });

  test("an admin is still warned, at validate and at merge", async () => {
    const warning = `${TABLE}: routes[2] 'hush2' changes nothing: without it, hush2 goes to #hush through routes[3] 'hush*' with the same name and senders`;
    const v = await validate({ "people/attention/ada.yaml": "hidden_channels: []\n" }, adaToken);
    expect(JSON.parse(v.text).warnings).toContain(warning);
    const m = await draftAndMerge({ "people/attention/ada.yaml": "hidden_channels: [general]\n" }, adaToken);
    expect(JSON.parse(m.text).warnings).toContain(warning);
  });

  test("a member's draft that breaks a route to a hidden channel is refused without naming it", async () => {
    // Zed may not delete it either way; the refusal says only that a file they cannot read has a problem.
    const r = await validate({ [SECRET]: null }, zedToken);
    expect(r.status).toBe(422);
    expect(r.text).not.toMatch(/hush|routes\[/);
    expect(JSON.parse(r.text).invalid).toEqual([{ path: "", message: expect.stringMatching(/^\d+ problems? in configuration you cannot read: ask an installation admin$/) }]);
  });
});

describe("moving a routed channel", () => {
  test("its channel admin is refused, told it changes email routes, naming no route", async () => {
    const before = (await active(env.ctx)).rev;
    const r = await call("POST", "/v1/channels/ch_mvr/move", { parent: "general" }, bobToken);
    expect(r.status).toBe(403);
    expect(JSON.parse(r.text).title).toBe("Moving this channel would change its email routes, in the routing table only installation admins change (ADR 0021). Ask an installation admin to move it.");
    expect(r.text).not.toMatch(/hush|moved@|routes\[/);
    expect((await active(env.ctx)).rev).toBe(before);
  });

  test("an admin's move rewrites the table, and mail to it still lands there", async () => {
    const d = await call("POST", "/v1/channels/ch_mvr/move", { parent: "general" }, adaToken);
    expect(d.status).toBe(200);
    const j = JSON.parse(d.text) as { id: string; version: number; diff_hash: string };
    expect((await call("POST", `/v1/config/drafts/${j.id}/merge`, { expected_version: j.version, diff_hash: j.diff_hash }, adaToken)).status).toBe(200);
    const snap = await active(env.ctx);
    expect(snap.files[TABLE]).toContain("{ address: moved, channel: general/mvr }");
    expect(snap.email!.routes.exact.get("moved")!.channel).toBe("ch_mvr");
    // And a parent move: general/mvr follows general.
    const p = await call("POST", `/v1/channels/${snap.byPath.get("general")}/move`, { parent: "dev" }, adaToken);
    expect(p.status).toBe(200);
    const pj = JSON.parse(p.text) as { id: string; version: number; diff_hash: string };
    expect((await call("POST", `/v1/config/drafts/${pj.id}/merge`, { expected_version: pj.version, diff_hash: pj.diff_hash }, adaToken)).status).toBe(200);
    const after = await active(env.ctx);
    expect(after.files[TABLE]).toContain("{ address: moved, channel: dev/general/mvr }");
    expect(after.email!.routes.exact.get("support")!.channel).toBe(snap.byPath.get("general")!);
  });
});
