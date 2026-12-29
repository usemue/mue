// Reading an older configuration revision (`config.export?rev`, `config.file?rev`, the web's History → Download): a
// source's governing channel is found in that revision, and the current policy decides by that channel's ID. A
// restricted sub-channel removed or moved since stays hidden in old revisions; a channel the reader can see now stays
// readable at its old path. And `config.revisions?before=<number>` pages back past the newest 50.
// Drafts (`config.drafts.get`, `config.drafts.list`) follow the same rule: a merged draft's paths are judged in the
// revision it produced, an open one's in its candidate tree and the current one. A channel only an open draft would
// create is judged by its definition there (a public sub-channel is as readable as its parent; a restricted one is not).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft, updateDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let adaToken: string; // owner
let bobToken: string; // a plain member: reads channels/hp, not its restricted sub-channels
let caraToken: string; // a member who administers channels/rp (not an installation admin)
let R: string; // the revision with every channel at its old path
let draftA: string; // merged: created restricted channels/rp/vault (removed since)
let draftB: string; // merged: created restricted channels/rp/safe (moved to channels/safe since)
let draftC: string; // merged: created public channels/rp/open (moved to channels/open since)
let draftO: string; // open: would create restricted channels/rp/locked
let draftP: string; // open: would create public channels/rp/fresh
let draftM: string; // open: would create public channels/rp/merged (Cara merges it)
const seenBefore: Record<string, number> = {}; // Bob's draft-show status before the removal and moves

const ch = (id: string, title: string, extra = "") => `schema: 1\nid: ${id}\ntitle: ${title}\n${extra}`;
const RESTRICTED = "access:\n  restricted: true\n";
const VAULT = "channels/hp/vault/notes.md";
const SAFE = "channels/hp/safe/notes.md";
const PUB = "channels/hp/pub/notes.md";

async function get(path: string, token: string) {
  const res = await app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: res.status, json: JSON.parse(await res.text()) as any };
}
async function apply(files: Record<string, string | null>) {
  return (await applyDraft(files)).rev;
}
async function applyDraft(files: Record<string, string | null>) {
  const ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, files, "setup");
  return { id: d.id, rev: (await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).rev };
}
async function token(memberId: string) {
  const t = await issueTicket(env.ctx, "cli-login", memberId, null);
  const res = await app.fetch(new Request("http://test/v1/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: t }) }));
  return (JSON.parse(await res.text()) as { token: string }).token;
}
const exported = async (tok: string) => Object.keys((await get(`/v1/config/export?rev=${R}`, tok)).json.files);
const fileAt = (path: string, tok: string) => get(`/v1/config/file?rev=${R}&path=${encodeURIComponent(path)}`, tok);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  await apply({
    "people/members/bob.yaml": "id: mb_hbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/cara.yaml": "id: mb_hcara\nname: Cara\nkind: human\nrole: member\nteams: [people]\n",
  });
  R = await apply({
    "channels/hp/channel.yaml": ch("ch_hp", "Parent"),
    "channels/hp/vault/channel.yaml": ch("ch_hvault", "Vault", RESTRICTED),
    [VAULT]: "vault secret\n",
    "channels/hp/safe/channel.yaml": ch("ch_hsafe", "Safe", RESTRICTED),
    [SAFE]: "safe secret\n",
    "channels/hp/pub/channel.yaml": ch("ch_hpub", "Pub"),
    [PUB]: "public note\n",
    "channels/hq/channel.yaml": ch("ch_hq", "Other"),
  });
  adaToken = await token(env.actor("ada").memberId);
  bobToken = await token((await active(env.ctx)).byHandle.get("bob")!);
  caraToken = await token((await active(env.ctx)).byHandle.get("cara")!);
  // At R the member reads the parent and the public channel, not the restricted ones.
  expect(await exported(bobToken)).toEqual(expect.arrayContaining([PUB, "channels/hp/channel.yaml"]));
  expect(await exported(bobToken)).not.toContain(VAULT);
  // Drafts that create sub-channels of the public channels/rp.
  await apply({ "channels/rp/channel.yaml": ch("ch_rp", "RP", "access:\n  grants:\n    admin: [member:cara]\n") });
  draftA = (await applyDraft({ "channels/rp/vault/channel.yaml": ch("ch_rvault", "RVault", RESTRICTED), "channels/rp/vault/notes.md": "rp vault secret\n" })).id;
  draftB = (await applyDraft({ "channels/rp/safe/channel.yaml": ch("ch_rsafe", "RSafe", RESTRICTED), "channels/rp/safe/notes.md": "rp safe secret\n" })).id;
  draftC = (await applyDraft({ "channels/rp/open/channel.yaml": ch("ch_ropen", "ROpen"), "channels/rp/open/notes.md": "rp open note\n" })).id;
  draftO = (await createDraft(env.ctx, env.actor("ada").memberId, { "channels/rp/locked/channel.yaml": ch("ch_rlocked", "RLocked", RESTRICTED), "channels/rp/locked/notes.md": "rp locked secret\n" }, "open")).id;
  for (const id of [draftA, draftB, draftC, draftO]) seenBefore[id] = (await get(`/v1/config/drafts/${id}`, bobToken)).status;
  // Since R: vault removed, safe moved to the top level, pub moved under hq.
  await apply({
    "channels/hp/vault/channel.yaml": null, [VAULT]: null,
    "channels/hp/safe/channel.yaml": null, [SAFE]: null,
    "channels/safe/channel.yaml": ch("ch_hsafe", "Safe", RESTRICTED), "channels/safe/notes.md": "safe secret\n",
    "channels/hp/pub/channel.yaml": null, [PUB]: null,
    "channels/hq/pub/channel.yaml": ch("ch_hpub", "Pub"), "channels/hq/pub/notes.md": "public note\n",
    // And the drafts' channels: rp/vault removed, rp/safe and rp/open moved to the top level.
    "channels/rp/vault/channel.yaml": null, "channels/rp/vault/notes.md": null,
    "channels/rp/safe/channel.yaml": null, "channels/rp/safe/notes.md": null,
    "channels/safe2/channel.yaml": ch("ch_rsafe", "RSafe", RESTRICTED), "channels/safe2/notes.md": "rp safe secret\n",
    "channels/rp/open/channel.yaml": null, "channels/rp/open/notes.md": null,
    "channels/open/channel.yaml": ch("ch_ropen", "ROpen"), "channels/open/notes.md": "rp open note\n",
  });
  const open = async (dir: string, id: string) =>
    (await createDraft(env.ctx, env.actor("ada").memberId, { [`channels/rp/${dir}/channel.yaml`]: ch(id, dir), [`channels/rp/${dir}/notes.md`]: `rp ${dir} note\n` }, "open")).id;
  draftP = await open("fresh", "ch_rfresh");
  draftM = await open("merged", "ch_rmerged");
});
afterAll(() => env.close());

test("a removed restricted sub-channel's old sources stay hidden from a member", async () => {
  const files = await exported(bobToken);
  expect(files).not.toContain(VAULT);
  expect(files).not.toContain("channels/hp/vault/channel.yaml");
  expect((await fileAt(VAULT, bobToken)).status).toBe(404);
});

test("a restricted sub-channel moved to the top level stays hidden at its old path", async () => {
  const files = await exported(bobToken);
  expect(files).not.toContain(SAFE);
  expect(files).not.toContain("channels/hp/safe/channel.yaml");
  expect((await fileAt(SAFE, bobToken)).status).toBe(404);
});

test("an admin still reads both", async () => {
  expect(await exported(adaToken)).toEqual(expect.arrayContaining([VAULT, SAFE]));
  expect((await fileAt(VAULT, adaToken)).json.text).toBe("vault secret\n");
  expect((await fileAt(SAFE, adaToken)).json.text).toBe("safe secret\n");
});

test("a moved channel the member can read now stays readable at its old path", async () => {
  expect(await exported(bobToken)).toEqual(expect.arrayContaining([PUB, "channels/hp/pub/channel.yaml", "channels/hp/channel.yaml"]));
  expect((await fileAt(PUB, bobToken)).json.text).toBe("public note\n");
});

const draft = (id: string, tok: string) => get(`/v1/config/drafts/${id}`, tok);

test("a merged draft that created a restricted sub-channel stays hidden once that channel is removed or moved", async () => {
  for (const id of [draftA, draftB]) {
    expect(seenBefore[id]).toBe(404);
    const r = await draft(id, bobToken);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.json)).not.toContain("secret");
  }
});

test("an open draft that would create a restricted sub-channel is hidden from a member", async () => {
  expect(seenBefore[draftO]).toBe(404);
  expect((await draft(draftO, bobToken)).status).toBe(404);
  const listed = (await get("/v1/config/drafts", bobToken)).json as { id: string }[];
  expect(listed.map((d) => d.id)).not.toContain(draftO);
  expect(((await get("/v1/config/drafts", adaToken)).json as { id: string }[]).map((d) => d.id)).toContain(draftO);
});

test("an admin still reads those drafts", async () => {
  expect((await draft(draftA, adaToken)).json.files["channels/rp/vault/notes.md"]).toBe("rp vault secret\n");
  expect((await draft(draftB, adaToken)).json.files["channels/rp/safe/notes.md"]).toBe("rp safe secret\n");
  expect((await draft(draftO, adaToken)).json.files["channels/rp/locked/notes.md"]).toBe("rp locked secret\n");
});

test("a draft that created a public channel stays readable after the channel moves", async () => {
  expect(seenBefore[draftC]).toBe(200);
  const r = await draft(draftC, bobToken);
  expect(r.status).toBe(200);
  expect(r.json.files["channels/rp/open/notes.md"]).toBe("rp open note\n");
});

// Who sees which draft: Bob (a member of channels/rp) and Cara (its channel admin), never installation admins.
const DRAFTS: [string, () => string, boolean][] = [
  ["open, would create a public sub-channel", () => draftP, true],
  ["open, would create a restricted sub-channel", () => draftO, false],
  ["merged, created a restricted sub-channel since removed", () => draftA, false],
  ["merged, created a restricted sub-channel since moved", () => draftB, false],
  ["merged, created a public sub-channel since moved", () => draftC, true],
];
for (const [who, tok] of [["Bob", () => bobToken], ["Cara", () => caraToken]] as const) {
  for (const [what, id, shown] of DRAFTS) {
    test(`${who}: a draft ${what} is ${shown ? "readable" : "hidden"}`, async () => {
      const r = await draft(id(), tok());
      expect(r.status).toBe(shown ? 200 : 404);
      if (!shown) expect(JSON.stringify(r.json)).not.toContain("secret");
      if (what.startsWith("open")) {
        const listed = ((await get("/v1/config/drafts", tok())).json as { id: string }[]).map((d) => d.id);
        expect(listed.includes(id())).toBe(shown);
      }
    });
  }
}

test("the parent channel's admin merges an open draft that creates a public sub-channel the way mue draft-merge does", async () => {
  const d = await draft(draftM, caraToken); // config.drafts.get, then config.drafts.merge with its version and hash
  expect(d.status).toBe(200);
  const res = await app.fetch(new Request(`http://test/v1/config/drafts/${draftM}/merge`, {
    method: "POST",
    headers: { authorization: `Bearer ${caraToken}`, "content-type": "application/json" },
    body: JSON.stringify({ expected_version: d.json.version, diff_hash: d.json.diff_hash }),
  }));
  expect(res.status).toBe(200);
  expect((await active(env.ctx)).byPath.get("rp/merged")).toBe("ch_rmerged");
});

test("reading every version of an open draft caches no candidate snapshot", async () => {
  const ada = env.actor("ada").memberId;
  let version = Number((await draft(draftP, bobToken)).json.version);
  const before = env.ctx.snapshots.size;
  for (let i = 0; i < 5; i++) {
    version = Number((await updateDraft(env.ctx, ada, draftP, version, { "channels/rp/fresh/notes.md": `rp fresh note ${i}\n` })).version);
    expect((await draft(draftP, bobToken)).status).toBe(200);
    expect((await get("/v1/config/drafts", bobToken)).status).toBe(200);
  }
  expect(env.ctx.snapshots.size).toBe(before);
});

test("config.revisions pages back with before=<number>", async () => {
  for (let i = 0; i < 52; i++) await apply({ "ops/history-paging.md": `edit ${i}\n` });
  const newest = (await get("/v1/config/revisions", bobToken)).json as { id: string; number: number | string }[];
  expect(newest).toHaveLength(50);
  const last = Number(newest.at(-1)!.number);
  const older = (await get(`/v1/config/revisions?before=${last}`, bobToken)).json as { id: string; number: number | string }[];
  expect(older.length).toBeGreaterThan(0);
  expect(Number(older[0]!.number)).toBe(last - 1);
  expect(older.every((r) => Number(r.number) < last)).toBe(true);
  // The oldest revision is reachable, and exports by its id.
  const first = older.at(-1)!;
  expect((await get(`/v1/config/export?rev=${first.id}`, adaToken)).status).toBe(200);
  for (const before of ["r3", "9223372036854775808", "9".repeat(400)]) {
    const bad = await get(`/v1/config/revisions?before=${before}`, bobToken);
    expect([bad.status, bad.json.code]).toEqual([422, "bad_field"]);
  }
});
