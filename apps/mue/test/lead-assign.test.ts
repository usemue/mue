// Who may assign a project's lead (ADR 0009; I2): a lead carries the will of the
// member who controls it. Checked when a write creates project.yaml or changes its lead: or lead_channel:, against the
// owner the server holds (never a file field).
// Who may post in the lead channel talks to the lead, so moving it is assigning the lead again.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { leadAssignmentProblem, type Actor } from "../src/domain/access.ts";
import { leadChannel } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
const who = new Map<string, Actor>();
const as = (h: string) => who.get(h)!;

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the project.\n---\nYou lead this project.\n";
// Everyone reads the leads channel; only people and the agents named here may post in it.
const LEADS = (restricted: boolean) =>
  `schema: 1\nid: ch_leads\ntitle: Leads\naccess:\n${restricted ? "  restricted: true\n" : ""}  grants:\n    post: [team:people, member:rep1, member:rep2, member:peeragent, member:stewarded, member:boss]\n`;
const agent = (h: string, extra = "") => `id: mb_la${h}\nname: ${h}\nkind: agent\nrole: member\n${extra}`;
const human = (h: string, extra = "") => `id: mb_la${h}\nname: ${h}\nkind: human\nrole: member\n${extra}`;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, as("ada").memberId, files, "lead assignment test");
  return mergeDraft(env.ctx, as("ada"), d.id, d.version, d.diff_hash);
}
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const write = (h: string, slug: string, text: string) => content.writeDoc(env.ctx, as(h), { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
const refusal = async (h: string, slug: string, text: string) => {
  const e = await fails(write(h, slug, text));
  expect(code(e)).toBe("plan_invalid");
  return e.message;
};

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
    "people/members/stewarded.yaml": agent("stewarded", "steward: mia\n"),
    "people/members/mute.yaml": agent("mute", "manager: mia\n"),
    "people/members/boss.yaml": "id: mb_laboss\nname: Boss\nkind: agent\nrole: admin\nmanager: mia\n",
    "people/teams.yaml": `${snap0.files["people/teams.yaml"]!.trimEnd()}\n  squad: { title: Squad, manager: lou }\n`,
    "channels/leads/channel.yaml": LEADS(false),
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
    // Department lead channels: one restricted, one where the people team and bea's agent post.
    "channels/rleads/channel.yaml": "schema: 1\nid: ch_rleads\ntitle: Restricted leads\naccess:\n  restricted: true\n",
    // Boss posts here by a member's grant: outside a restricted channel its lead acts as a member, not by its role.
    "channels/squadleads/channel.yaml": "schema: 1\nid: ch_squadleads\ntitle: Squad leads\naccess:\n  grants:\n    post: [team:people, member:rep1, member:peeragent, member:boss]\n",
  });
  const snap = await active(env.ctx);
  for (const h of ["top", "mia", "lou", "bea", "dan", "rep1", "rep2", "boss"]) who.set(h, { memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
});
afterAll(() => env.close());

describe("an agent lead is below its writer, and its owner is the writer or above (point 1)", () => {
  test("a member names their direct report, and an indirect report through a team manager", async () => {
    await write("mia", "direct", "title: Direct\nlead: rep1\n");
    await write("mia", "indirect", "title: Indirect\nlead: rep2\n");
    expect((await content.getProject(env.ctx, as("mia"), "indirect")).lead).toBe("rep2");
    // project-new owns the project for its creator, so the same works without naming the owner.
    expect((await content.createProject(env.ctx, as("mia"), { slug: "made", title: "Made", goal: "A goal.", lead: "rep1" })).lead).toBe("rep1");
  });

  test("a peer's agent, or an agent they only steward, is refused", async () => {
    expect(await refusal("mia", "peer", "title: Peer\nlead: peeragent\n")).toMatch(/@peeragent is not below you in People/);
    expect(await refusal("mia", "stew", "title: Stew\nlead: stewarded\n")).toMatch(/being its steward does not count/);
  });

  test("the owner is the writer or someone above them; someone else is refused", async () => {
    // The owner is the server's: a raw create is the writer's, and project-new names another only if they may.
    expect((await content.getProject(env.ctx, as("ada"), "direct")).owner).toBe("mia");
    await content.createProject(env.ctx, as("mia"), { slug: "up", title: "Up", goal: "Up.", lead: "rep1", owner: "top" });
    for (const [slug, owner] of [["side", "bea"], ["down", "lou"]] as const) {
      await content.createProject(env.ctx, as("ada"), { slug, title: slug, goal: "Owned elsewhere.", owner });
      // lou is below mia, so lou may not own mia's choice; bea is beside her.
      expect(await refusal("mia", slug, `title: ${slug}\ngoal: Owned elsewhere.\nlead: rep1\n`)).toMatch(new RegExp(`owner \\(@${owner}\\) is neither you nor above you`));
    }
  });

  test("an owner or admin names any member agent", async () => {
    await write("ada", "admins", "title: Admins\nlead: peeragent\n");
  });

  test("another member's edit of the goal only is not rechecked; a change of lead or owner is", async () => {
    await write("bea", "direct", "title: Direct\nlead: rep1\ngoal: Bea's clearer goal.\n");
    expect((await content.getProject(env.ctx, as("ada"), "direct")).goal).toBe("Bea's clearer goal.");
    expect(await refusal("bea", "direct", "title: Direct\nlead: rep2\n")).toMatch(/@rep2 is not below you/);
    // The owner is no file field: naming one is refused, and the stored owner stays.
    expect(await refusal("bea", "direct", "title: Direct\nowner: bea\nlead: rep1\n")).toMatch(/the owner is not a file field/);
    expect((await content.getProject(env.ctx, as("ada"), "direct")).owner).toBe("mia");
  });

  test("a lead who cannot post in the leads channel is refused, a person or an agent", async () => {
    expect(await refusal("ada", "deaf", "title: Deaf\nlead: dan\n")).toMatch(/@dan may not read and post in the lead channel leads/);
    expect(await refusal("mia", "mute", "title: Mute\nlead: mute\n")).toMatch(/@mute may not read and post/);
    // A person lead has no org-chart condition: nothing runs for them.
    await write("mia", "person", "title: Person\nlead: bea\n");
  });
});

describe("owner and admin agents lead only by an owner's or admin's choice (point 4)", () => {
  test("a member names an admin agent: refused; an admin may, while the leads channel is unrestricted too (its lead acts there as a member)", async () => {
    expect(await refusal("mia", "bossy", "title: Bossy\nlead: boss\n")).toMatch(/only an owner or admin makes it a lead/);
    await write("ada", "bossy-open", "title: Bossy open\nlead: boss\n");
    expect((await content.getProject(env.ctx, as("ada"), "bossy-open")).lead).toBe("boss");
  });

  test("in a restricted leads channel an admin names an admin agent, and no member-agent lead is admitted", async () => {
    await apply({ "channels/leads/channel.yaml": LEADS(true) });
    await write("ada", "bossy", "title: Bossy\nlead: boss\n");
    expect((await content.getProject(env.ctx, as("ada"), "bossy")).lead).toBe("boss");
    expect(await refusal("ada", "member-led", "title: Member led\nlead: rep1\n")).toMatch(/@rep1 may not read and post/);
    await apply({ "channels/leads/channel.yaml": LEADS(false) });
  });

  test("the editor's refusal is the server's: one rule, one text", async () => {
    const snap = await active(env.ctx);
    const e = await refusal("mia", "same", "title: Same\nlead: peeragent\n");
    expect(e).toBe(`projects/same/project.yaml: ${leadAssignmentProblem(snap, as("mia"), { lead: "peeragent", ownerId: as("mia").memberId }, leadChannel(snap, undefined))}`);
  });
});

describe("the lead channel is the project's own", () => {
  test("an admin agent leads from a restricted lead_channel while leads: is unrestricted; an admin may move it out", async () => {
    await write("ada", "bossy-dept", "title: Bossy dept\nlead: boss\nlead_channel: rleads\n");
    expect((await content.getProject(env.ctx, as("ada"), "bossy-dept")).lead).toBe("boss");
    // Out of the restricted channel, its lead acts as a member there (ADR 0009).
    await write("ada", "bossy-dept", "title: Bossy dept\nlead: boss\nlead_channel: squadleads\n");
    expect((await content.getProject(env.ctx, as("ada"), "bossy-dept")).lead_channel).toMatchObject({ path: "squadleads" });
  });

  test("changing lead_channel re-checks the assignment, as a change of lead does", async () => {
    await write("mia", "moving", "title: Moving\nlead: rep1\n");
    // bea may post in squadleads but rep1 is not below her: she may not point its lead there.
    expect(await refusal("bea", "moving", "title: Moving\nlead: rep1\nlead_channel: squadleads\n")).toMatch(/@rep1 is not below you/);
    await write("mia", "moving", "title: Moving\nlead: rep1\nlead_channel: squadleads\n");
    // The lead must read and post in the new channel: rep2 may not in squadleads.
    expect(await refusal("mia", "moving", "title: Moving\nlead: rep2\nlead_channel: squadleads\n")).toMatch(/@rep2 may not read and post in the lead channel squadleads/);
  });
});
