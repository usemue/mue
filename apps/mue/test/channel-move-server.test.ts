// Moving a channel through the server (`channels.move`, ADR 0007): the move is worked out from the whole active
// configuration, refused when it would change what the mover cannot read or send a route elsewhere, and its draft
// refuses to merge once anything it was worked out from changed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { holds } from "../src/domain/access.ts";
import { resolveChannelRef } from "../src/domain/config.ts";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft, proposeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: string; // owner
let bob: string; // a plain member who administers mva and mvb
let adaToken: string;
let bobToken: string;

const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: m }\n";
const ch = (id: string, title: string, extra = "") => `schema: 1\nid: ${id}\ntitle: ${title}\n${extra}`;
const BOB = "access:\n  grants:\n    admin: [member:bob]\n";
const RESTRICTED = "access:\n  restricted: true\n";
const routes = (...to: string[]) => `process:\n${RUN}  exits:\n    done:\n      kind: settle\n      create:\n${to.map((c) => `        - { channel: ${c}, title: Next }\n`).join("")}`;

async function call(path: string, body: unknown, token: string) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, any> };
}
const move = (id: string, parent: string, token: string) => call(`/v1/channels/${id}/move`, { parent }, token);
const merge = (d: Record<string, any>, token: string) => call(`/v1/config/drafts/${d["id"]}/merge`, { expected_version: d["version"], diff_hash: d["diff_hash"] }, token);
async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada, files, "setup");
  await mergeDraft(env.ctx, { memberId: ada, sessionKind: "cli" }, d.id, d.version, d.diff_hash);
}
async function token(memberId: string) {
  const t = await issueTicket(env.ctx, "cli-login", memberId, null);
  const res = await app.fetch(new Request("http://test/v1/auth/exchange", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: t }) }));
  return (JSON.parse(await res.text()) as { token: string }).token;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada").memberId;
  await apply({
    "people/members/bob.yaml": "id: mb_mvbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "channels/mva/channel.yaml": ch("ch_mva", "A", BOB),
    "channels/mvb/channel.yaml": ch("ch_mvb", "B", BOB),
  });
  bob = (await active(env.ctx)).byHandle.get("bob")!;
  adaToken = await token(ada);
  bobToken = await token(bob);
});
afterAll(() => env.close());

describe("a sub-channel the mover cannot see", () => {
  beforeAll(() => apply({
    "channels/mva/w/channel.yaml": ch("ch_mvw", "W"),
    "channels/mva/w/x/channel.yaml": ch("ch_mvx", "X"),
    "channels/mva/w/x/priv/channel.yaml": ch("ch_mvpriv", "Private", RESTRICTED),
  }));

  test("refuses a channel admin's move, naming nothing hidden, and changes nothing", async () => {
    const before = (await active(env.ctx)).rev;
    const r = await move("ch_mvw", "ch_mvb", bobToken);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.json)).not.toMatch(/priv/i);
    expect((await active(env.ctx)).rev).toBe(before);
  });

  test("an owner's move carries every descendant, with the same IDs and parents", async () => {
    const d = await move("ch_mvw", "ch_mvb", adaToken);
    expect(d.status).toBe(200);
    expect(d.json["path"]).toBe("mvb/w");
    expect((await merge(d.json, adaToken)).status).toBe(200);
    const snap = await active(env.ctx);
    expect(snap.channels.get("ch_mvpriv")!.path).toBe("mvb/w/x/priv");
    expect(snap.channels.get("ch_mvpriv")!.parentId).toBe("ch_mvx");
    expect(snap.channels.get("ch_mvw")!.parentId).toBe("ch_mvb");
    expect(Object.keys(snap.files).some((f) => f.startsWith("channels/mva/w/"))).toBe(false);
  });
});

describe("routes keep their target channels", () => {
  test("a relative route to a channel the mover cannot see still lands on it", async () => {
    await apply({
      "channels/mva/esc/channel.yaml": ch("ch_mvaesc", "A escalations", RESTRICTED),
      "channels/mvb/esc/channel.yaml": ch("ch_mvbesc", "B escalations"),
      "channels/mva/r/channel.yaml": ch("ch_mvr", "R", routes("../esc")),
    });
    const d = await move("ch_mvr", "ch_mvb", bobToken);
    expect(d.status).toBe(200);
    expect((await merge(d.json, bobToken)).status).toBe(200);
    const snap = await active(env.ctx);
    const r = snap.channels.get("ch_mvr")!;
    expect(r.path).toBe("mvb/r");
    expect(resolveChannelRef(snap, r.path, r.process.exits!["done"]!.create![0]!.channel)).toBe("ch_mvaesc");
  });

  test("a route from a shared base that would land elsewhere refuses the move (done.create and on_error)", async () => {
    await apply({
      "channels/mvc/channel.yaml": ch("ch_mvc", "C"),
      "channels/mvc/esc/channel.yaml": ch("ch_mvcesc", "C escalations"),
      "channels/mvc/_exits.yaml": routes("../esc"),
      "channels/mvc/_errors.yaml": "process:\n  on_error: { channel: ../esc }\n",
      "channels/mvc/e/channel.yaml": ch("ch_mvce", "E", "extends: ../_exits.yaml\n"),
      "channels/mvc/o/channel.yaml": ch("ch_mvco", "O", `extends: ../_errors.yaml\nprocess:\n${RUN}`),
      "channels/mvd/channel.yaml": ch("ch_mvd", "D"),
      "channels/mvd/esc/channel.yaml": ch("ch_mvdesc", "D escalations"),
    });
    for (const id of ["ch_mvce", "ch_mvco"]) {
      const before = await active(env.ctx);
      const r = await move(id, "ch_mvd", adaToken);
      expect(r.status).toBe(409);
      expect(r.json["code"]).toBe("route_changed");
      expect(r.json["title"]).toMatch(/shared _\*\.yaml base/);
      expect((await active(env.ctx)).rev).toBe(before.rev);
      expect(before.files["channels/mvc/_exits.yaml"]).toBe(routes("../esc"));
    }
  });
});

describe("a move draft against a configuration that moved on", () => {
  beforeAll(() => apply({
    "channels/mve/channel.yaml": ch("ch_mve", "E", BOB),
    "channels/mve/w/channel.yaml": ch("ch_mvew", "W"),
    "channels/mvf/channel.yaml": ch("ch_mvf", "F"),
  }));

  test("an edit to a moved file merged after the draft wins: the move answers 409", async () => {
    const d = await move("ch_mvew", "ch_mvf", adaToken);
    await apply({ "channels/mve/w/channel.yaml": ch("ch_mvew", "W, renamed") });
    const r = await merge(d.json, adaToken);
    expect(r.status).toBe(409);
    expect((await active(env.ctx)).files["channels/mve/w/channel.yaml"]).toContain("W, renamed");
  });

  test("a sub-channel added after the draft: the merge answers 409 and the child stays put", async () => {
    const d = await move("ch_mvew", "ch_mvf", adaToken);
    await apply({ "channels/mve/w/new/channel.yaml": ch("ch_mvewnew", "New") });
    const r = await merge(d.json, adaToken);
    expect(r.status).toBe(409);
    expect(r.json["code"]).toBe("draft_conflict");
    expect((await active(env.ctx)).channels.get("ch_mvewnew")!.path).toBe("mve/w/new");
  });

  test("the same holds when the merge comes from an approved proposal", async () => {
    // Bob administers mve but not the top level: his move to the top is proposed.
    const d = await move("ch_mvew", "/", bobToken);
    expect(d.status).toBe(200);
    expect((await merge(d.json, bobToken)).status).toBe(403);
    const { question_id } = await proposeDraft(env.ctx, bob, d.json["id"]);
    await apply({ "channels/mve/w/later/channel.yaml": ch("ch_mvewlater", "Later") });
    const r = await call(`/v1/asks/${question_id}/answer`, { answer: "approve" }, adaToken);
    expect(r.status).toBe(409);
    expect((await active(env.ctx)).channels.get("ch_mvewlater")!.path).toBe("mve/w/later");
  });
});

test("a name taken by a channel the mover cannot see gets the next free one", async () => {
  await apply({
    "channels/mvg/channel.yaml": ch("ch_mvg", "G", BOB),
    "channels/mvg/z/channel.yaml": ch("ch_mvgz", "Z"),
    "channels/mvh/channel.yaml": ch("ch_mvh", "H", BOB),
    "channels/mvh/z/channel.yaml": ch("ch_mvhz", "Hidden Z", RESTRICTED),
  });
  const d = await move("ch_mvgz", "ch_mvh", bobToken);
  expect(d.status).toBe(200);
  expect(d.json["path"]).toBe("mvh/z-2");
  expect((await merge(d.json, bobToken)).status).toBe(200);
  expect((await active(env.ctx)).channels.get("ch_mvgz")!.path).toBe("mvh/z-2");
});

test("a parent the mover cannot see is not found", async () => {
  const r = await move("ch_mvgz", "ch_mvhz", bobToken);
  expect(r.status).toBe(404);
});

describe("everything a move was worked out from must be as it was at merge", () => {
  const approve = async (d: Record<string, any>) => {
    const { question_id } = await proposeDraft(env.ctx, bob, d["id"]);
    return call(`/v1/asks/${question_id}/answer`, { answer: "approve" }, adaToken);
  };
  const via = { merge: (d: Record<string, any>) => merge(d, adaToken), approval: approve };
  const BOB_ONLY = "access:\n  grants:\n    admin: [member:bob]\n    read: [member:bob]\n";
  let cal: string;
  beforeAll(async () => {
    await apply({
      "people/members/cal.yaml": "id: mb_mvcal\nname: Cal\nkind: human\nrole: member\nteams: [people]\n",
      "channels/rva/channel.yaml": ch("ch_rva", "RA", BOB),
      "channels/rvb/channel.yaml": ch("ch_rvb", "RB", BOB_ONLY),
      "channels/rva/esc/channel.yaml": ch("ch_rvaesc", "RA escalations"),
      "channels/rvb/esc/channel.yaml": ch("ch_rvbesc", "RB escalations"),
    });
    cal = (await active(env.ctx)).byHandle.get("cal")!;
  });

  for (const [how, finish] of Object.entries(via)) {
    test(`a channel created under the destination after the draft is not adopted (${how})`, async () => {
      const z = `z${how}`;
      await apply({ [`channels/rva/${z}/channel.yaml`]: ch(`ch_rv${z}`, "Z", "access:\n  grants:\n    read: [member:cal]\n") });
      const d = await move(`ch_rv${z}`, "ch_rvb", how === "merge" ? adaToken : bobToken);
      expect(d.status).toBe(200);
      expect(d.json["path"]).toBe(`rvb/${z}`);
      await apply({ [`channels/rvb/${z}/new/channel.yaml`]: ch(`ch_rvnew${how}`, "New") });
      const r = await finish(d.json);
      expect(r.status).toBe(409);
      expect(r.json["code"]).toBe("draft_conflict");
      const snap = await active(env.ctx);
      const added = snap.channels.get(`ch_rvnew${how}`)!;
      expect(added.parentId).toBe("ch_rvb");
      expect(holds(snap, cal, "read", added)).toBe(false);
      expect(snap.channels.get(`ch_rv${z}`)!.path).toBe(`rva/${z}`);
    });
  }

  const ROUTES = { "done.create": routes("../esc"), on_error: `process:\n${RUN}  on_error: { channel: ../esc }\n` };
  for (const [kind, routed] of Object.entries(ROUTES)) {
    for (const [how, finish] of Object.entries(via)) {
      test(`an inherited base that gains a route (${kind}) after the draft refuses the stale move (${how})`, async () => {
        const n = `${kind === "on_error" ? "o" : "d"}${how}`;
        const base = `channels/rva/_base${n}.yaml`;
        await apply({
          [base]: `process:\n${RUN}`,
          [`channels/rva/w${n}/channel.yaml`]: ch(`ch_rvw${n}`, "W", `extends: ../_base${n}.yaml\n`),
        });
        const d = await move(`ch_rvw${n}`, "ch_rvb", how === "merge" ? adaToken : bobToken);
        expect(d.status).toBe(200);
        await apply({ [base]: routed });
        const r = await finish(d.json);
        expect(r.status).toBe(409);
        expect(r.json["code"]).toBe("draft_conflict");
        expect(JSON.stringify(r.json)).not.toMatch(/_base/);
        const snap = await active(env.ctx);
        const w = snap.channels.get(`ch_rvw${n}`)!;
        expect(w.path).toBe(`rva/w${n}`);
        const route = kind === "on_error" ? w.process.on_error!.channel : w.process.exits!["done"]!.create![0]!.channel;
        expect(resolveChannelRef(snap, w.path, route)).toBe("ch_rvaesc");
      });
    }
  }

  test("a guard on a base the mover may not read is neither shown nor named, and still holds", async () => {
    await apply({
      "channels/rvhid/channel.yaml": ch("ch_rvhid", "Hidden", RESTRICTED),
      "channels/rvhid/_deep.yaml": `process:\n${RUN}`,
      "channels/rva/_pub.yaml": "extends: ../rvhid/_deep.yaml\n",
      "channels/rva/wh/channel.yaml": ch("ch_rvwh", "W", "extends: ../_pub.yaml\n"),
    });
    const d = await move("ch_rvwh", "ch_rvb", bobToken);
    expect(d.status).toBe(200);
    expect(JSON.stringify(d.json)).not.toMatch(/rvhid/);
    expect(Object.keys(d.json["expect"])).toContain("channels/rva/_pub.yaml");
    const shown = await app.fetch(new Request(`http://test/v1/config/drafts/${d.json["id"]}`, { headers: { authorization: `Bearer ${bobToken}` } }));
    expect(shown.status).toBe(200);
    expect(await shown.text()).not.toMatch(/rvhid/);
    await apply({ "channels/rvhid/_deep.yaml": `process:\n${RUN}  on_error: { channel: ../esc }\n` });
    const r = await merge(d.json, bobToken);
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.json)).not.toMatch(/rvhid|_deep/);
    expect((await active(env.ctx)).channels.get("ch_rvwh")!.path).toBe("rva/wh");
  });

  test("someone who may not merge the move learns nothing from it about a base that changed", async () => {
    await apply({ "channels/rva/_basex.yaml": `process:\n${RUN}`, "channels/rva/wx/channel.yaml": ch("ch_rvwx", "W", "extends: ../_basex.yaml\n") });
    // Bob administers rva but not the top level: his merge is refused either way.
    const d = await move("ch_rvwx", "/", bobToken);
    expect(d.status).toBe(200);
    const control = await merge(d.json, bobToken);
    await apply({ "channels/rva/_basex.yaml": `process:\n${RUN}  on_error: { channel: ../esc }\n` });
    const r = await merge(d.json, bobToken);
    expect(control.status).toBe(403);
    expect(r).toEqual(control);
  });
});

describe("a caller's expect", () => {
  const draft = (files: Record<string, string>, expect: Record<string, string>) => call("/v1/config/drafts", { title: "t", files, expect }, bobToken);
  const edit = { "channels/mva/note.md": "hello\n" };

  test("unchanged on a folder the draft does not change is refused, hidden or not, before anything is read", async () => {
    const hidden = await draft(edit, { "channels/mvh/z/": "unchanged" });
    const shown = await draft(edit, { "channels/mvg/": "unchanged" });
    expect(hidden.status).toBe(422);
    expect(hidden.json["code"]).toBe("bad_expect");
    expect(shown.status).toBe(422);
    expect(shown.json["code"]).toBe("bad_expect");
  });

  describe("unchanged is the server's alone: an ancestor of a changed file cannot watch what the caller cannot read", () => {
    let carl: string;
    let carlToken: string;
    const mine = { "channels/mvq/note.md": "hello\n" };
    const attention = { "people/attention/carl.yaml": "hidden_channels: []\n" };
    beforeAll(async () => {
      await apply({
        "people/members/carl.yaml": "id: mb_mvcarl\nname: Carl\nkind: human\nrole: member\nteams: [people]\n",
        "channels/mvq/channel.yaml": ch("ch_mvq", "Q", BOB),
        "channels/mvq/priv/channel.yaml": ch("ch_mvqpriv", "Private", RESTRICTED),
        "channels/mvq/priv/notes.md": "one\n",
        "people/attention/ada.yaml": "hidden_channels: []\n",
      });
      carl = (await active(env.ctx)).byHandle.get("carl")!;
      carlToken = await token(carl);
    });

    test("a channel admin's guard on their channel's folder or channels/ is refused", async () => {
      for (const folder of ["channels/mvq/", "channels/"]) {
        const r = await draft(mine, { [folder]: "unchanged" });
        expect(r.status).toBe(422);
        expect(r.json["code"]).toBe("bad_expect");
      }
    });

    test("a member's guard on people/ over their own attention file is refused", async () => {
      for (const folder of ["people/", "people/attention/"]) {
        const r = await call("/v1/config/drafts", { title: "t", files: attention, expect: { [folder]: "unchanged" } }, carlToken);
        expect(r.status).toBe(422);
        expect(r.json["code"]).toBe("bad_expect");
      }
    });

    test("the probes cannot be built, and the drafts they would guard merge whatever hidden content changed", async () => {
      await expect(createDraft(env.ctx, bob, mine, "probe", { "channels/mvq/": "unchanged" })).rejects.toMatchObject({ code: "bad_expect" });
      await expect(createDraft(env.ctx, carl, attention, "probe", { "people/": "unchanged" })).rejects.toMatchObject({ code: "bad_expect" });
      const admin = await draft(mine, {});
      const member = await call("/v1/config/drafts", { title: "t", files: attention }, carlToken);
      await apply({ "channels/mvq/priv/notes.md": "two\n", "people/attention/ada.yaml": "hidden_channels: [ch_mva]\n" });
      expect((await merge(admin.json, bobToken)).status).toBe(200);
      expect((await merge(member.json, carlToken)).status).toBe(200);
    });

    test("someone who may not merge a draft touching a file they cannot read gets the same 403 after it changed", async () => {
      const d = await call("/v1/config/drafts", { title: "t", files: { "channels/mvq/priv/notes.md": "mine\n" } }, carlToken);
      expect(d.status).toBe(200);
      const control = await merge(d.json, carlToken);
      await apply({ "channels/mvq/priv/notes.md": "three\n" });
      const r = await merge(d.json, carlToken);
      expect(control.status).toBe(403);
      expect(r).toEqual(control);
    });
  });
});

describe("a merger's authority is theirs now, over the draft as it was made", () => {
  let dan: string; // a member promoted to installation admin after the drafts were made
  let erin: string; // a channel admin demoted after drafting
  let danToken: string;
  let erinToken: string;
  const DAN = (role: string) => `id: mb_mvdan\nname: Dan\nkind: human\nrole: ${role}\nteams: [people]\n`;
  const ERIN_ONLY = "access:\n  grants:\n    admin: [member:erin]\n    read: [member:erin]\n";
  beforeAll(async () => {
    await apply({
      "people/members/dan.yaml": DAN("member"),
      "people/members/erin.yaml": "id: mb_mverin\nname: Erin\nkind: human\nrole: member\nteams: [people]\n",
      "channels/dm/channel.yaml": ch("ch_dm", "DM", ERIN_ONLY),
      "channels/dm/notes.md": "one\n",
    });
    const snap = await active(env.ctx);
    dan = snap.byHandle.get("dan")!;
    erin = snap.byHandle.get("erin")!;
    danToken = await token(dan);
    erinToken = await token(erin);
  });

  test("an admin promoted after a draft was proposed merges it and approves it", async () => {
    const draft = (n: string) => call("/v1/config/drafts", { title: n, files: { [`channels/${n}/channel.yaml`]: ch(`ch_${n}`, n) } }, bobToken);
    const direct = await draft("promoted");
    const proposed = await draft("approved");
    expect(direct.status).toBe(200);
    expect(proposed.status).toBe(200);
    const { question_id } = await proposeDraft(env.ctx, bob, proposed.json["id"]);
    expect((await merge(direct.json, danToken)).status).toBe(403);
    await apply({ "people/members/dan.yaml": DAN("admin") });
    expect((await merge(direct.json, danToken)).status).toBe(200);
    const r = await call(`/v1/asks/${question_id}/answer`, { answer: "approve" }, danToken);
    expect(r.status).toBe(200);
    const snap = await active(env.ctx);
    expect(r.json["applied"]).toBe(snap.rev);
    expect(snap.channels.has("ch_promoted")).toBe(true);
    expect(snap.channels.has("ch_approved")).toBe(true);
  });

  test("a channel admin demoted after drafting gets the same 403 before and after a hidden edit to a file the draft touches", async () => {
    const d = await call("/v1/config/drafts", { title: "t", files: { "channels/dm/notes.md": "mine\n" } }, erinToken);
    expect(d.status).toBe(200);
    await apply({ "channels/dm/channel.yaml": ch("ch_dm", "DM", RESTRICTED) });
    const control = await merge(d.json, erinToken);
    await apply({ "channels/dm/notes.md": "two\n" });
    const r = await merge(d.json, erinToken);
    expect(control.status).toBe(403);
    expect(r).toEqual(control);
    expect((await active(env.ctx)).files["channels/dm/notes.md"]).toBe("two\n");
  });

  // The channel that governs a touched path now, not only the one that governed it when the draft was made.
  describe("a path whose governing channel changed since the draft", () => {
    let fay: string; // administers sx; a restricted sx/sub appears later
    let gus: string; // administers rp/gm under a restricted rp; gm moves out later, keeping its ID
    let fayToken: string;
    let gusToken: string;
    const grant = (h: string) => `access:\n  grants:\n    admin: [member:${h}]\n    read: [member:${h}]\n`;
    const member = (h: string) => `id: mb_mv${h}\nname: ${h}\nkind: human\nrole: member\nteams: [people]\n`;
    beforeAll(async () => {
      await apply({
        "people/members/fay.yaml": member("fay"),
        "people/members/gus.yaml": member("gus"),
        "channels/sx/channel.yaml": ch("ch_sx", "SX", grant("fay")),
        "channels/rp/channel.yaml": ch("ch_rp", "RP", RESTRICTED),
        "channels/rp/gm/channel.yaml": ch("ch_gm", "GM", grant("gus")),
      });
      const snap = await active(env.ctx);
      fay = snap.byHandle.get("fay")!;
      gus = snap.byHandle.get("gus")!;
      fayToken = await token(fay);
      gusToken = await token(gus);
    });
    // The same draft, merged directly and approved through its proposal.
    async function both(memberId: string, tok: string, files: Record<string, string>) {
      const d = await call("/v1/config/drafts", { title: "t", files }, tok);
      expect(d.status).toBe(200);
      const { question_id } = await proposeDraft(env.ctx, memberId, d.json["id"]);
      return async () => ({ merge: await merge(d.json, tok), approve: await call(`/v1/asks/${question_id}/answer`, { answer: "approve" }, tok) });
    }

    test("a restricted sub-channel created after the draft: the same 403 before and after a hidden edit (merge and approve)", async () => {
      const attempt = await both(fay, fayToken, { "channels/sx/sub/notes.md": "mine\n" });
      await apply({ "channels/sx/sub/channel.yaml": ch("ch_sxsub", "Sub", RESTRICTED) });
      const control = await attempt();
      await apply({ "channels/sx/sub/notes.md": "hidden\n" });
      const r = await attempt();
      expect(control.merge.status).toBe(403);
      expect(control.approve.status).toBe(403);
      expect(r).toEqual(control);
      expect((await active(env.ctx)).files["channels/sx/sub/notes.md"]).toBe("hidden\n");
    });

    test("a channel moved out from under a restricted parent: the same 403 before and after the owner writes the old path (merge and approve)", async () => {
      const attempt = await both(gus, gusToken, { "channels/rp/gm/notes.md": "mine\n" });
      await apply({ "channels/rp/gm/channel.yaml": null, "channels/gm/channel.yaml": ch("ch_gm", "GM", grant("gus")) });
      const control = await attempt();
      await apply({ "channels/rp/gm/notes.md": "hidden\n" });
      const r = await attempt();
      expect(control.merge.status).toBe(403);
      expect(control.approve.status).toBe(403);
      expect(r).toEqual(control);
      expect((await active(env.ctx)).files["channels/rp/gm/notes.md"]).toBe("hidden\n");
    });

    test("the same admin still merges and approves a fresh draft in the parent they still administer", async () => {
      const direct = await call("/v1/config/drafts", { title: "t", files: { "channels/sx/a.md": "a\n" } }, fayToken);
      expect((await merge(direct.json, fayToken)).status).toBe(200);
      const proposed = await call("/v1/config/drafts", { title: "t", files: { "channels/sx/b.md": "b\n" } }, fayToken);
      const { question_id } = await proposeDraft(env.ctx, fay, proposed.json["id"]);
      expect((await call(`/v1/asks/${question_id}/answer`, { answer: "approve" }, fayToken)).status).toBe(200);
      const snap = await active(env.ctx);
      expect(snap.files["channels/sx/a.md"]).toBe("a\n");
      expect(snap.files["channels/sx/b.md"]).toBe("b\n");
    });
  });
});

test("a move that breaks a file the mover cannot read answers 422 naming only what they can read", async () => {
  await apply({
    "channels/mvsens/channel.yaml": ch("ch_mvsens", "Sensitive", "access:\n  sensitive: true\n  grants:\n    admin: [member:bob]\n"),
    "channels/mva/fw/channel.yaml": ch("ch_mvfw", "FW"),
    "channels/mva/fr/channel.yaml": ch("ch_mvfr", "FR", routes("ch_mvfw")),
    "channels/fhid/channel.yaml": ch("ch_fhid", "Hidden", `${RESTRICTED}${routes("ch_mvfw")}`),
  });
  const before = (await active(env.ctx)).rev;
  const r = await move("ch_mvfw", "ch_mvsens", bobToken);
  expect(r.status).toBe(422);
  expect(r.json["code"]).toBe("config_invalid");
  const invalid = r.json["invalid"] as { path: string; message: string }[];
  expect(invalid.some((i) => i.path === "channels/mva/fr/channel.yaml")).toBe(true);
  expect(invalid.at(-1)).toEqual({ path: "", message: expect.stringMatching(/cannot read/) });
  expect(JSON.stringify(r.json)).not.toMatch(/fhid|Hidden/);
  expect((await active(env.ctx)).rev).toBe(before);
});

test("mue move makes the move draft and says how to merge or propose it", async () => {
  await apply({ "channels/mva/cli/channel.yaml": ch("ch_mvcli", "CLI") });
  const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
  const dir = await Bun.$`mktemp -d`.text();
  const mue = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir.trim(), MUE_CONFIG_DIR: dir.trim(), MUE_SERVER: server.url.href, MUE_TOKEN: bobToken },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  try {
    const missing = await mue("move", "ch_mvcli");
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("--parent");
    const r = await mue("move", "ch_mvcli", "--parent", "ch_mvb");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^cd_\S+ v1 hash \S+: #mvb\/cli \(1 channel\)\nmerge: mue draft-merge cd_\S+ {3}propose: mue draft-propose cd_\S+\n$/);
    const id = /^(cd_\S+)/.exec(r.out)![1]!;
    const shown = await app.fetch(new Request(`http://test/v1/config/drafts/${id}`, { headers: { authorization: `Bearer ${bobToken}` } }));
    const d = await shown.json() as Record<string, any>;
    expect((await merge(d, bobToken)).status).toBe(200);
    expect((await active(env.ctx)).channels.get("ch_mvcli")!.path).toBe("mvb/cli");
  } finally {
    server.stop(true);
    await Bun.$`rm -rf ${dir.trim()}`;
  }
});
