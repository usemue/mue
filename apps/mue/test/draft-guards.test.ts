// Draft mechanisms the flow canvas's New step leans on: create-only paths (`expect: absent`), what a new
// channel inherits not counting as added installation-admin keys, and a draft never showing a file its
// author may not read.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { newId } from "../src/domain/ids.ts";
import { Problem } from "../src/domain/problem.ts";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: Actor;
let bob: Actor;
let bobToken: string;
let carol: string; // administers only lab/narrow, which an installation admin narrowed to no secrets
let merge: string; // dev/merge's file, as an admin reads it
const MERGE = "channels/dev/merge/channel.yaml";

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof Problem) return e.code;
    throw e;
  }
}

async function call(method: string, path: string, body?: unknown, auth = bobToken) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, text: await res.text() };
}

const NARROW = "access:\n  secrets: []\n  grants:\n    admin: [member:carol]\n";
const channel = (title: string, extra = "") => `schema: 1\nid: ${newId("ch")}\ntitle: ${title}\n${extra}`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  // Bob is a plain member who administers `lab`, a channel with secrets and agents of its own; dev/merge is restricted.
  // Carol administers only `lab/narrow`, which an installation admin narrowed to no secrets.
  const snap = await active(env.ctx);
  merge = snap.files[MERGE]!.replace("access:\n", "access:\n  restricted: true\n");
  const setup = await createDraft(env.ctx, ada.memberId, {
    "people/members/bob.yaml": `id: ${newId("mb")}\nname: Bob\nkind: human\nrole: member\nteams: [people]\n`,
    "people/members/carol.yaml": `id: ${newId("mb")}\nname: Carol\nkind: human\nrole: member\nteams: [people]\n`,
    "secrets.yaml": "lab-key:\n  grants: { use: [member:claude] }\nother-key:\n  grants: { use: [member:claude] }\n",
    "channels/lab/channel.yaml": channel("Lab", "ops:\n  agents: [claude]\naccess:\n  secrets: [lab-key]\n  grants:\n    admin: [member:bob]\n"),
    "channels/lab/narrow/channel.yaml": channel("Narrow", NARROW),
    [MERGE]: merge,
  }, "setup");
  await mergeDraft(env.ctx, ada, setup.id, setup.version, setup.diff_hash);
  const after = await active(env.ctx);
  bob = { memberId: after.byHandle.get("bob")!, sessionKind: "cli" };
  carol = after.byHandle.get("carol")!;
  const t = await issueTicket(env.ctx, "cli-login", bob.memberId, null);
  bobToken = JSON.parse((await call("POST", "/v1/auth/exchange", { ticket: t }, "")).text)["token"];
});
afterAll(() => env.close());

describe("a channel admin adds a channel under a parent with secrets and agents", () => {
  test("a plain child merges: what it inherits is not added", async () => {
    const d = await createDraft(env.ctx, bob.memberId, { "channels/lab/plain/channel.yaml": channel("Plain") }, "plain");
    expect(await code(mergeDraft(env.ctx, bob, d.id, d.version, d.diff_hash))).toBe("ok");
    const ch = (await active(env.ctx)).channels.get((await active(env.ctx)).byPath.get("lab/plain")!)!;
    expect(ch.secretNames).toEqual(["lab-key"]);
    expect(ch.ops.agents).toEqual(["claude"]);
  });

  test("a child that adds a secret or an agent still needs an installation admin", async () => {
    for (const [name, extra] of [
      ["secret", "access:\n  secrets: [lab-key, other-key]\n"],
      ["agent", "ops:\n  agents: [claude, codex]\n"],
    ] as const) {
      const d = await createDraft(env.ctx, bob.memberId, { [`channels/lab/${name}/channel.yaml`]: channel(name, extra) }, name);
      expect(await code(mergeDraft(env.ctx, bob, d.id, d.version, d.diff_hash))).toBe("forbidden");
    }
  });
});

describe("the admin of a narrowed channel cannot get its parent's keys back", () => {
  const NARROW_FILE = "channels/lab/narrow/channel.yaml";
  const why = async (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? `${e.code}: ${e.message}` : Promise.reject(e)));

  test("a new id in place is compared with the channel that was at that path", async () => {
    const d = await createDraft(env.ctx, carol, { [NARROW_FILE]: channel("Narrow", "access:\n  grants:\n    admin: [member:carol]\n") }, "re-id");
    expect(await why(mergeDraft(env.ctx, { memberId: carol, sessionKind: "cli" }, d.id, d.version, d.diff_hash))).toMatch(/^forbidden: .*installation-admin keys/);
  });

  test("deleting it and creating a child beneath compares the child with it, not with lab", async () => {
    const d = await createDraft(env.ctx, carol, { [NARROW_FILE]: null, "channels/lab/narrow/x/channel.yaml": channel("X") }, "recreate");
    expect(await why(mergeDraft(env.ctx, { memberId: carol, sessionKind: "cli" }, d.id, d.version, d.diff_hash))).toMatch(/^forbidden: .*installation-admin keys/);
  });

  test("a plain child of it still merges, and an installation admin may re-id it", async () => {
    const d = await createDraft(env.ctx, carol, { "channels/lab/narrow/plain/channel.yaml": channel("Plain") }, "plain");
    expect(await why(mergeDraft(env.ctx, { memberId: carol, sessionKind: "cli" }, d.id, d.version, d.diff_hash))).toBe("ok");
    const snap = await active(env.ctx);
    expect(snap.channels.get(snap.byPath.get("lab/narrow/plain")!)!.secretNames).toEqual([]);
    const a = await createDraft(env.ctx, ada.memberId, { [NARROW_FILE]: channel("Narrow") }, "re-id by an admin");
    expect(await why(mergeDraft(env.ctx, ada, a.id, a.version, a.diff_hash))).toBe("ok");
  });
});

describe("create-only drafts (expect: absent)", () => {
  test("the stale-list race: the second create of a path is refused at create and at merge", async () => {
    const path = "channels/lab/race/channel.yaml";
    const early = await createDraft(env.ctx, bob.memberId, { [path]: channel("Race B") }, "b", { [path]: "absent" });
    const a = await createDraft(env.ctx, bob.memberId, { [path]: channel("Race A") }, "a", { [path]: "absent" });
    await mergeDraft(env.ctx, bob, a.id, a.version, a.diff_hash);
    // Created after A's merge (from a list loaded before it): refused at create.
    expect(await code(createDraft(env.ctx, bob.memberId, { [path]: channel("Race B") }, "b", { [path]: "absent" }))).toBe("path_exists");
    // Created before A's merge: refused at merge.
    expect(await code(mergeDraft(env.ctx, bob, early.id, early.version, early.diff_hash))).toBe("path_exists");
    expect((await active(env.ctx)).files[path]).toContain("Race A");
  });

  test("a hidden restricted sibling is refused without showing the file", async () => {
    const r = await call("POST", "/v1/config/drafts", { files: { [MERGE]: channel("Merge") }, title: "new step", expect: { [MERGE]: "absent" } });
    expect(r.status).toBe(409);
    expect(JSON.parse(r.text)["code"]).toBe("path_exists");
    const id = /id: "?(ch_[0-9a-z]+)/i.exec(merge)![1]!;
    for (const secret of [id, "A person merges", "restricted"]) expect(r.text).not.toContain(secret);
  });

  test("expect is only `absent`, and only for paths the draft changes", async () => {
    const path = "channels/lab/odd/channel.yaml";
    expect(await code(createDraft(env.ctx, bob.memberId, { [path]: channel("Odd") }, "odd", { [path]: "present" as "absent" }))).toBe("bad_expect");
    expect(await code(createDraft(env.ctx, bob.memberId, { [path]: channel("Odd") }, "odd", { "channels/lab/other/channel.yaml": "absent" }))).toBe("bad_expect");
  });
});

test("a draft's preview leaves out `before` for a path its reader may not read", async () => {
  // An ordinary draft over the restricted file: its author sees no `before`; an admin sees the whole diff.
  const created = await call("POST", "/v1/config/drafts", { files: { [MERGE]: channel("Merge") }, title: "overwrite" });
  expect(created.status).toBe(200);
  const draftId = JSON.parse(created.text)["id"];
  const mine = await call("GET", `/v1/config/drafts/${draftId}`);
  expect(mine.status).toBe(200);
  expect(mine.text).not.toContain("A person merges");
  expect(JSON.parse(mine.text)["diff"][0]).toMatchObject({ path: MERGE, before: null, redacted: true });
  const t = await issueTicket(env.ctx, "cli-login", ada.memberId, null);
  const adaToken = JSON.parse((await call("POST", "/v1/auth/exchange", { ticket: t }, "")).text)["token"];
  const theirs = JSON.parse((await call("GET", `/v1/config/drafts/${draftId}`, undefined, adaToken)).text);
  expect(theirs["diff"][0]["before"]).toBe(merge);
  expect(theirs["diff"][0]["redacted"]).toBeUndefined();
});
