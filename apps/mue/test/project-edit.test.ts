// The editor's lead options and the project edit, in the server and the CLI.
// `lead-options` asks the write's own rule (`leadAssignment`), so it offers exactly what a write of project.yaml accepts;
// `PATCH /v1/projects/:slug` (`mue project-edit`) changes keys of project.yaml and keeps the rest, written whole through
// the same plan checks. Refusals carry a role-based wording that names no file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { FEED_EVERY } from "../src/server/leadfeed.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
const who = new Map<string, Actor>();
const as = (h: string) => who.get(h)!;

const TEMPLATE = (title: string) => `---\ntitle: ${title}\ndescription: Leads the project.\n---\nYou lead this project.\n`;
const agent = (h: string, extra = "") => `id: mb_pe${h}\nname: ${h}\nkind: agent\nrole: member\n${extra}`;
const human = (h: string, extra = "") => `id: mb_pe${h}\nname: ${h}\nkind: human\nrole: member\n${extra}`;
/** A file name or a configuration key a member would have to edit: the UI never shows one. */
const NAMES_A_FILE = /\.ya?ml|\.md\b|policies\/|ops\/|lead_channel:|leads:|lead:/;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, as("ada").memberId, files, "project edit test");
  return mergeDraft(env.ctx, as("ada"), d.id, d.version, d.diff_hash);
}
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const projectFile = async (slug: string) => (await content.readDoc(env.ctx, as("ada"), `projects/${slug}/project.yaml`)).text;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  who.set("ada", env.actor("ada"));
  const snap0 = await active(env.ctx);
  await apply({
    // top manages mia; mia manages rep1 (manager: line) and lou, who manages team squad, where rep2 is.
    "people/members/top.yaml": human("top", "teams: [people]\n"),
    "people/members/mia.yaml": human("mia", "teams: [people]\nmanager: top\n"),
    "people/members/lou.yaml": human("lou", "teams: [people]\nmanager: mia\n"),
    "people/members/bea.yaml": human("bea", "teams: [people]\n"),
    "people/members/dan.yaml": human("dan"),
    "people/members/rep1.yaml": agent("rep1", "manager: mia\n"),
    "people/members/rep2.yaml": agent("rep2", "teams: [squad]\n"),
    "people/members/peeragent.yaml": agent("peeragent", "manager: bea\n"),
    "people/members/mute.yaml": agent("mute", "manager: mia\n"),
    "people/members/boss.yaml": "id: mb_peboss\nname: Boss\nkind: agent\nrole: admin\nmanager: mia\n",
    "people/teams.yaml": `${snap0.files["people/teams.yaml"]!.trimEnd()}\n  squad: { title: Squad, manager: lou }\n`,
    // Everyone reads the leads channel; people and the named agents post there.
    // Boss posts here by a member's grant: outside a restricted channel its lead acts as a member, not by its role.
    "channels/leads/channel.yaml": "schema: 1\nid: ch_peleads\ntitle: Leads\naccess:\n  grants:\n    post: [team:people, member:rep1, member:rep2, member:peeragent, member:boss]\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE("Default lead"),
    "policies/leads/careful.md": TEMPLATE("Careful lead"),
    // A department lead channel where the people team and rep1 post, and a restricted one.
    "channels/squadleads/channel.yaml": "schema: 1\nid: ch_pesquad\ntitle: Squad leads\naccess:\n  grants:\n    post: [team:people, member:rep1]\n",
    "channels/rleads/channel.yaml": "schema: 1\nid: ch_perleads\ntitle: Restricted leads\naccess:\n  restricted: true\n",
    // Only top edits projects/locked/.
    "taxonomy/tags.yaml": `${(snap0.files["taxonomy/tags.yaml"] ?? "paths:\n").trimEnd()}\n  "workspace:projects/locked/": { grants: { edit: [member:top] } }\n`,
  });
  const snap = await active(env.ctx);
  for (const h of ["top", "mia", "lou", "bea", "dan", "rep1", "rep2", "boss"]) who.set(h, { memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
});
afterAll(() => env.close());

describe("lead options", () => {
  test("a member may make the lead only an agent below them who may post there, or a person who may", async () => {
    const o = await content.leadOptions(env.ctx, as("mia"), {});
    expect(o.channel).toEqual({ path: "leads", default: true, restricted: false });
    expect(o.owner).toBe("mia");
    // ada is the installation's owner: a person who may post anywhere.
    expect(o.members.map((m) => m.handle)).toEqual(["ada", "bea", "lou", "mia", "rep1", "rep2", "top"]);
    const why = Object.fromEntries(o.excluded.map((m) => [m.handle, m.code]));
    expect(why).toEqual({ peeragent: "lead_not_managed", claude: "lead_not_managed", codex: "lead_not_managed", mute: "lead_cannot_post", boss: "lead_privileged", dan: "lead_cannot_post" });
    // Every reason is by role and names no file; the CLI's text may.
    for (const m of o.excluded) expect(m.reason).not.toMatch(NAMES_A_FILE);
    expect(o.excluded.find((m) => m.handle === "peeragent")!.reason).toBe("@peeragent is not below you in People: you can make only an agent you manage a lead. Its manager, an owner or an admin can.");
  });

  test("the lead picker follows the channel: rep2 may not post in squadleads; a restricted channel is not offered", async () => {
    const o = await content.leadOptions(env.ctx, as("mia"), { lead_channel: "squadleads" });
    expect(o.channel).toEqual({ path: "squadleads", default: false, restricted: false });
    expect(o.members.map((m) => m.handle)).toContain("rep1");
    expect(o.excluded.find((m) => m.handle === "rep2")).toMatchObject({ code: "lead_cannot_post" });
    // Ordinary channels where mia may read and post (the seed lets members post in most); not the restricted one.
    expect(o.channels.map((c) => c.path)).toEqual(expect.arrayContaining(["leads", "squadleads", "general"]));
    expect(o.channels.map((c) => c.path)).not.toContain("rleads");
    expect(o.leads).toEqual({ path: "leads", resolves: true, allowed: true });
    const r = await content.leadOptions(env.ctx, as("mia"), { lead_channel: "rleads" });
    expect(r).toMatchObject({ channel: null, members: [], excluded: [], problem: { code: "lead_channel_unknown" } });
    expect(r.problem!.ui).not.toMatch(NAMES_A_FILE);
    // dan may not post in either lead channel, so neither is offered, the installation's default included
    // whoever makes a lead there must read and post in it, as in a declared lead channel.
    const d = await content.leadOptions(env.ctx, as("dan"), {});
    expect(d.channels.map((c) => c.path)).not.toContain("leads");
    expect(d.channels.map((c) => c.path)).not.toContain("squadleads");
    expect(d).toMatchObject({ leads: { path: "leads", allowed: false }, channel: null, members: [], problem: { code: "leads_no_post" } });
    expect(d.problem!.ui).not.toMatch(NAMES_A_FILE);
  });

  test("owners: a member names themselves or someone above them; an admin anyone", async () => {
    expect((await content.leadOptions(env.ctx, as("mia"), {})).owners.map((o) => o.handle)).toEqual(["mia", "top"]);
    expect((await content.leadOptions(env.ctx, as("lou"), {})).owners.map((o) => o.handle)).toEqual(["lou", "mia", "top"]);
    expect((await content.leadOptions(env.ctx, as("ada"), {})).owners.length).toBe((await active(env.ctx)).members.size);
    // An owner who is not above the writer leaves every agent of theirs out, as the write would.
    const side = await content.leadOptions(env.ctx, as("mia"), { owner: "bea" });
    expect(side.excluded.find((m) => m.handle === "rep1")).toMatchObject({ code: "lead_owner_not_above" });
  });

  test("an admin may make an admin agent the lead from any lead channel; a member never", async () => {
    // Unrestricted, its lead acts as a member (ADR 0013); restricted, as an admin in an admitted wake.
    expect((await content.leadOptions(env.ctx, as("ada"), {})).members.map((m) => m.handle)).toContain("boss");
    const r = await content.leadOptions(env.ctx, as("ada"), { lead_channel: "rleads" });
    expect(r.members.map((m) => m.handle)).toContain("boss");
    expect((await content.leadOptions(env.ctx, as("mia"), {})).excluded.find((m) => m.handle === "boss")).toMatchObject({ code: "lead_privileged" });
  });

  test("without edit on the project's file there is nowhere to create a lead", async () => {
    const o = await content.leadOptions(env.ctx, as("mia"), { project: "locked" });
    expect(o).toMatchObject({ edit: false, channels: [], members: [], problem: { code: "no_edit" } });
    expect(o.problem!.ui).not.toMatch(NAMES_A_FILE);
    expect((await content.leadOptions(env.ctx, as("top"), { project: "locked" })).edit).toBe(true);
  });

  test("parity: a member is offered exactly when the write accepts them, with the same refusal", async () => {
    const snap = await active(env.ctx);
    for (const [writer, channel] of [["mia", null], ["mia", "squadleads"], ["bea", null], ["lou", "squadleads"], ["dan", null]] as const) {
      const o = await content.leadOptions(env.ctx, as(writer), { lead_channel: channel });
      for (const id of snap.members.keys()) {
        const h = snap.members.get(id)!.handle;
        const slug = `par-${writer}-${channel ?? "def"}-${h}`;
        const made = await content.createProject(env.ctx, as(writer), { slug, title: slug, goal: "Parity.", lead: h, lead_channel: channel }).then(() => null, (e) => e as Problem);
        // Nowhere to make a lead: every write is refused with the same problem.
        const left = o.problem ?? o.excluded.find((m) => m.handle === h);
        expect({ slug, accepted: made === null }).toEqual({ slug, accepted: !left });
        if (made && left) {
          expect(made.message).toBe(`projects/${slug}/project.yaml: ${left.text}`);
          expect(made.extra).toMatchObject({ reason: left.code, ui: "reason" in left ? left.reason : left.ui });
        }
      }
    }
  });
});

describe("editing a project", () => {
  test("each key given is set or removed; comments and keys the editor does not know are kept", async () => {
    await content.createProject(env.ctx, as("mia"), { slug: "edit-me", title: "Edit me", goal: "First goal.", lead: "rep1" });
    const before = await projectFile("edit-me");
    await content.writeDoc(env.ctx, as("mia"), { path: "projects/edit-me/project.yaml", text: `# kept comment\n${before}channel: dev # the plan's channel\n`, base_rev: "HEAD" });
    const p = await content.editProject(env.ctx, as("mia"), "edit-me", { set: { title: "Edited", goal: "A better goal.\nDone when it is.", feed_every: "10m", lead_prompt: "Be brief.", lead_model: "opus", lead_effort: "high", lead_template: "careful" } });
    expect(p).toMatchObject({ title: "Edited", goal: "A better goal.\nDone when it is.\n", feed_every: "10m", lead_run: { model: "opus", effort: "high" }, lead_template: { name: "careful" }, can: { edit: true } });
    const text = await projectFile("edit-me");
    expect(text).toContain("# kept comment\n");
    expect(text).toContain("channel: dev # the plan's channel\n");
    expect(text).toContain("lead_prompt: |\n  Be brief.\n");
    // Removed: the key leaves the file.
    await content.editProject(env.ctx, as("mia"), "edit-me", { set: { lead_model: null, lead_effort: null, feed_every: null } });
    expect(await projectFile("edit-me")).not.toMatch(/lead_model|lead_effort|feed_every/);
  });

  test("changing the lead channel moves the lead thread; clearing it sends it back; removing the lead keeps the thread", async () => {
    await content.createProject(env.ctx, as("mia"), { slug: "mover", title: "Mover", goal: "Move.", lead: "rep1" });
    const { lead_thread } = await content.getProject(env.ctx, as("mia"), "mover");
    const channelOf = async () => (await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${lead_thread}`)[0]!.channel_id;
    expect(await channelOf()).toBe("ch_peleads");
    expect((await content.editProject(env.ctx, as("mia"), "mover", { set: { lead_channel: "squadleads" } })).lead_channel).toMatchObject({ path: "squadleads", declared: true });
    expect(await channelOf()).toBe("ch_pesquad");
    await content.editProject(env.ctx, as("mia"), "mover", { set: { lead_channel: null } });
    expect(await channelOf()).toBe("ch_peleads");
    const p = await content.editProject(env.ctx, as("mia"), "mover", { set: { lead: null } });
    expect(p).toMatchObject({ lead: null, lead_thread });
    expect(await projectFile("mover")).not.toMatch(/^lead:/m);
  });

  test("the same checks as any write, with the editor's wording", async () => {
    await content.createProject(env.ctx, as("mia"), { slug: "checked", title: "Checked", goal: "Check.", lead: "rep1" });
    // bea may edit the file but rep1 is not below her.
    const e = await fails(content.editProject(env.ctx, as("bea"), "checked", { set: { lead: "rep2" } }));
    expect(e).toMatchObject({ status: 422, code: "plan_invalid", extra: { reason: "lead_not_managed" } });
    expect(e.extra["ui"]).not.toMatch(NAMES_A_FILE);
    for (const [set, reason] of [
      [{ lead_channel: "rleads" }, "lead_channel_unknown"], [{ feed_every: "10s" }, "feed_every_too_short"], [{ feed_every: "soon" }, "feed_every_invalid"],
      [{ lead_template: "nope" }, "template_missing"], [{ parent: "checked" }, "parent_self"], [{ parent: "nowhere" }, "parent_unknown"],
    ] as const) {
      const r = await fails(content.editProject(env.ctx, as("mia"), "checked", { set }));
      expect({ reason: r.extra["reason"], ui: NAMES_A_FILE.test(String(r.extra["ui"])) }).toEqual({ reason, ui: false });
    }
    // A cycle of parents.
    await content.createProject(env.ctx, as("mia"), { slug: "child", title: "Child", goal: "Child.", lead: "rep1", parent: "checked" });
    expect((await fails(content.editProject(env.ctx, as("mia"), "checked", { set: { parent: "child" } }))).extra["reason"]).toBe("parent_cycle");
    // Not a field, a title or goal removed, a blank value.
    expect((await fails(content.editProject(env.ctx, as("mia"), "checked", { set: { channel: "x" } as never }))).code).toBe("bad_field");
    expect((await fails(content.editProject(env.ctx, as("mia"), "checked", { set: { title: null } }))).code).toBe("bad_field");
    expect((await fails(content.editProject(env.ctx, as("mia"), "checked", { set: { lead: " " } }))).code).toBe("bad_field");
    expect((await fails(content.editProject(env.ctx, as("mia"), "checked", { set: {} }))).code).toBe("missing_field");
  });

  test("a lead in the installation's leads channel needs its writer to read and post there", async () => {
    // dan may not post in leads: creating a lead there, or assigning one on edit, is refused; a goal edit is not.
    const e = await fails(content.createProject(env.ctx, as("dan"), { slug: "dans", title: "Dan's", goal: "Mine.", lead: "bea" }));
    expect(e.extra).toMatchObject({ reason: "leads_no_post" });
    expect(e.message).toContain("leads: in ops/installation.yaml");
    await content.createProject(env.ctx, as("mia"), { slug: "dan-edits", title: "Dan edits", goal: "Edit.", lead: "bea" });
    expect((await content.editProject(env.ctx, as("dan"), "dan-edits", { set: { goal: "Dan's clearer goal." } })).goal).toBe("Dan's clearer goal.\n");
    expect((await fails(content.editProject(env.ctx, as("dan"), "dan-edits", { set: { lead: "top" } }))).extra["reason"]).toBe("leads_no_post");
    // A declared lead channel he may not post in is refused as before; one in a project without a lead is not a lead.
    await content.createProject(env.ctx, as("ada"), { slug: "dan-none", title: "None", goal: "None.", lead: "bea" });
    await content.editProject(env.ctx, as("ada"), "dan-none", { set: { lead: null } });
    expect((await content.editProject(env.ctx, as("dan"), "dan-none", { set: { title: "No lead, no check" } })).title).toBe("No lead, no check");
  });

  test("lead options say when an editor's save would withhold project.yaml from an agent lead (I4)", async () => {
    // rep1 leads in squadleads, where dan may not post: dan may edit the project, but his save would not reach rep1.
    await content.createProject(env.ctx, as("mia"), { slug: "withheld", title: "Withheld", goal: "Reach the lead.", lead: "rep1", lead_channel: "squadleads" });
    expect((await content.leadOptions(env.ctx, as("dan"), { project: "withheld" })).withheld).toEqual({ channel: "squadleads" });
    expect((await content.leadOptions(env.ctx, as("mia"), { project: "withheld" })).withheld).toBeNull();
    // A person lead gets no wake, and a new project has no lead yet: nothing to withhold.
    await content.createProject(env.ctx, as("mia"), { slug: "withheld-person", title: "Person", goal: "Person.", lead: "bea", lead_channel: "squadleads" });
    expect((await content.leadOptions(env.ctx, as("dan"), { project: "withheld-person" })).withheld).toBeNull();
    expect((await content.leadOptions(env.ctx, as("dan"), {})).withheld).toBeNull();
  });

  test("the owner moves only by transfer: to a member, enabled, themselves or above them unless they are an admin", async () => {
    const ownerId = async (slug: string) => (await env.sql<{ owner_id: string | null }[]>`select owner_id from projects where repo = 'workspace' and slug = ${slug}`)[0]!.owner_id;
    // top's project led by a person, and a lead-less one.
    await content.createProject(env.ctx, as("ada"), { slug: "own-person", title: "Person led", goal: "Own.", lead: "bea", owner: "top" });
    await content.createProject(env.ctx, as("ada"), { slug: "own-none", title: "Lead-less", goal: "Own.", lead: "bea", owner: "top" });
    await content.editProject(env.ctx, as("ada"), "own-none", { set: { lead: null } });
    const transfer = (h: string, slug: string, to: string) => content.transferProject(env.ctx, as(h), slug, { to });
    for (const slug of ["own-person", "own-none"]) {
      const text = await projectFile(slug);
      // Not a field: the edit form and a raw write refuse it, and point at transfer.
      expect((await fails(content.editProject(env.ctx, as("top"), slug, { set: { owner: "dan" } as never }))).code).toBe("owner_in_file");
      expect((await fails(content.writeDoc(env.ctx, as("top"), { path: `projects/${slug}/project.yaml`, text: `${text}owner: dan\n`, base_rev: "HEAD" }))).extra["reason"]).toBe("owner_in_file");
      // mia is below top: the project is not hers to hand on.
      for (const to of ["mia", "dan", "nonexistent-owner"]) expect((await fails(transfer("mia", slug, to))).code).toBe("owner_not_yours");
      // top holds it: a member, themselves or someone above them.
      for (const [to, code] of [["nonexistent-owner", "owner_not_member"], ["dan", "owner_not_above"], ["lou", "owner_not_above"]] as const) {
        const e = await fails(transfer("top", slug, to));
        expect({ slug, to, code: e.code, ui: NAMES_A_FILE.test(String(e.extra["ui"])) }).toEqual({ slug, to, code, ui: false });
      }
      expect(await projectFile(slug)).toBe(text);
      expect(await ownerId(slug)).toBe(who.get("top")!.memberId);
      // An admin may not name a non-member either, but names anyone who is one.
      expect((await fails(transfer("ada", slug, "nonexistent-owner"))).code).toBe("owner_not_member");
      await transfer("ada", slug, "dan");
      expect(await ownerId(slug)).toBe(who.get("dan")!.memberId);
      // An edit of another field saves as before, and leaves the owner alone.
      expect((await content.editProject(env.ctx, as("mia"), slug, { set: { goal: "Kept owner." } })).goal).toBe("Kept owner.\n");
      expect(await ownerId(slug)).toBe(who.get("dan")!.memberId);
      // dan holds it now and names only himself; top above him? No: back through an admin.
      expect((await fails(transfer("dan", slug, "top"))).code).toBe("owner_not_above");
      await transfer("ada", slug, "top");
      expect(await ownerId(slug)).toBe(who.get("top")!.memberId);
    }
    // Creating names the owner under the same rule.
    expect((await fails(content.createProject(env.ctx, as("mia"), { slug: "own-new", title: "New", goal: "New.", lead: "bea", owner: "dan" }))).code).toBe("owner_not_above");
    expect((await fails(content.createProject(env.ctx, as("ada"), { slug: "own-new", title: "New", goal: "New.", lead: "bea", owner: "nobody-here" }))).code).toBe("owner_not_member");
  });

  test("parity: lead options offer exactly the owners transfer accepts (QA-5)", async () => {
    const snap = await active(env.ctx);
    await content.createProject(env.ctx, as("ada"), { slug: "own-parity", title: "Parity", goal: "Parity.", owner: "mia" });
    for (const writer of ["mia", "lou", "top", "bea", "dan", "ada"]) {
      const offered = (await content.leadOptions(env.ctx, as(writer), { project: "own-parity" })).owners.map((o) => o.handle).sort();
      const accepted: string[] = [];
      for (const m of snap.members.values()) {
        const ok = await content.transferProject(env.ctx, as(writer), "own-parity", { to: m.handle }).then(() => true, () => false);
        if (ok) {
          accepted.push(m.handle);
          await content.transferProject(env.ctx, as("ada"), "own-parity", { to: "mia" });
        }
      }
      expect({ writer, owners: accepted.sort() }).toEqual({ writer, owners: offered });
    }
  });

  test("a stale base is a 409 the editor can show, never a merge; no edit access is a 403 by role", async () => {
    await content.createProject(env.ctx, as("mia"), { slug: "stale", title: "Stale", goal: "Stale.", lead: "rep1" });
    const read = await content.readDoc(env.ctx, as("mia"), "projects/stale/project.yaml");
    await content.editProject(env.ctx, as("mia"), "stale", { set: { title: "Someone else's title" } });
    const e = await fails(content.editProject(env.ctx, as("mia"), "stale", { set: { goal: "Mine." }, base_rev: `r${read.rev}` }));
    expect(e).toMatchObject({ status: 409, code: "stale_base" });
    expect(e.extra["ui"]).toMatch(/^Someone changed this project since you opened it/);
    expect((await content.getProject(env.ctx, as("mia"), "stale")).goal).toBe("Stale.\n");
    // The current revision is accepted.
    const now = await content.readDoc(env.ctx, as("mia"), "projects/stale/project.yaml");
    expect((await content.editProject(env.ctx, as("mia"), "stale", { set: { goal: "Mine." }, base_rev: `r${now.rev}` })).goal).toBe("Mine.\n");
    // projects/locked/ is top's to edit.
    await content.createProject(env.ctx, as("top"), { slug: "locked", title: "Locked", goal: "Locked.", lead: "bea" });
    expect((await content.getProject(env.ctx, as("mia"), "locked")).can.edit).toBe(false);
    const f = await fails(content.editProject(env.ctx, as("mia"), "locked", { set: { title: "Mine" } }));
    expect(f).toMatchObject({ status: 403, code: "forbidden" });
    expect(f.extra["ui"]).not.toMatch(NAMES_A_FILE);
  });
});

describe("the CLI", () => {
  test("mue lead-options and mue project-edit, as a member who is not an admin", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, as("mia").memberId, "cli");
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      const opts = await mue("lead-options", "--lead-channel", "squadleads");
      expect(opts.exit).toBe(0);
      expect(opts.out).toContain("lead channel: squadleads   owner: @mia\nmay lead:\n");
      expect(opts.out).toContain("  agent  @rep1\n");
      expect(opts.out).toContain("  @rep2: @rep2 may not read and post in the lead channel squadleads");
      expect(opts.out).toMatch(/\nchannels where you may create a lead: .*\bsquadleads; or the installation's leads: leads\nowners you may name: @mia, @top\n$/);
      const json = JSON.parse((await mue("lead-options", "--json")).out);
      expect(json).toEqual(JSON.parse(JSON.stringify(await content.leadOptions(env.ctx, as("mia"), {}))));
      // Create in the department channel, then edit everything the form edits.
      expect((await mue("project-new", "cli-dept", "--title", "CLI dept", "--goal", "Ship.", "--lead", "rep1", "--lead-channel", "squadleads")).exit).toBe(0);
      await Bun.write(`${dir}/goal.md`, "Ship it.\nDone when shipped.\n");
      const edited = await mue("project-edit", "cli-dept", "--title", "CLI department", "--goal", `@${dir}/goal.md`, "--template", "careful", "--parent", "checked", "--feed-every", "15m", "--lead-model", "opus");
      expect(edited).toMatchObject({ exit: 0, out: "cli-dept saved; lead @rep1, lead channel squadleads, parent checked\n" });
      expect(await content.getProject(env.ctx, as("mia"), "cli-dept")).toMatchObject({ title: "CLI department", goal: "Ship it.\nDone when shipped.\n", parent: "checked", feed_every: "15m", lead_template: { name: "careful" } });
      // The owner is not a field: project-transfer moves it, to a member who is mia or someone above her.
      expect((await mue("project-edit", "cli-dept", "--owner", "top")).exit).toBe(2);
      for (const owner of ["dan", "nonexistent-owner"]) {
        const r = await mue("project-transfer", "cli-dept", "--to", owner);
        expect({ owner, exit: r.exit === 0 }).toEqual({ owner, exit: false });
        expect(r.err).toContain(`'${owner}' is`);
      }
      expect(await mue("project-transfer", "cli-dept", "--to", "top")).toMatchObject({ exit: 0, out: "cli-dept now belongs to @top\n" });
      expect((await content.getProject(env.ctx, as("mia"), "cli-dept")).owner).toBe("top");
      expect(await projectFile("cli-dept")).not.toMatch(/^owner:/m);
      // Every key the form clears, the CLI clears: the defaults come back.
      await Bun.write(`${dir}/prompt.md`, "Be brief.\n");
      expect((await mue("project-edit", "cli-dept", "--lead-prompt", `@${dir}/prompt.md`, "--lead-effort", "high")).exit).toBe(0);
      expect(await content.getProject(env.ctx, as("mia"), "cli-dept")).toMatchObject({ lead_template: { name: "careful" }, lead_run: { model: "opus", effort: "high" }, feed_every: "15m" });
      expect((await mue("project-edit", "cli-dept", "--no-template", "--no-lead-prompt", "--no-lead-model", "--no-lead-effort", "--no-feed-every")).exit).toBe(0);
      expect(await projectFile("cli-dept")).not.toMatch(/^(lead_template|lead_prompt|lead_model|lead_effort|feed_every):/m);
      expect(await content.getProject(env.ctx, as("mia"), "cli-dept")).toMatchObject({ lead: "rep1", lead_template: { name: "default" }, lead_run: { model: null, effort: null }, feed_every: FEED_EVERY });
      expect((await mue("project-edit", "cli-dept", "--no-lead-channel", "--no-parent", "--no-lead")).out).toBe("cli-dept saved; lead (none), lead channel leads (the installation's leads:)\n");
      expect((await mue("project-edit", "cli-dept", "--no-owner")).exit).toBe(2);
      // A refusal keeps the CLI's text, which may name the file.
      const refused = await mue("project-edit", "cli-dept", "--lead", "peeragent");
      expect(refused.exit).not.toBe(0);
      expect(refused.err).toContain("@peeragent is not below you in People");
      expect((await mue("project-edit", "cli-dept")).exit).toBe(2);
      expect((await mue("project-edit", "cli-dept", "--lead", "rep1", "--no-lead")).exit).toBe(2);
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  }, 30_000); // starts the CLI many times
});
