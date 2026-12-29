// One trust rule, applied when a lead's wake is built (ADR 0009; I4, I4b, I5, I11): a
// wake's input carries text only from members who may post in the lead's channel now. Files are read at the
// project's last projected commit and paired with that commit's author; a write vouches only when it replaces the
// whole file; a continuation is offered only while the last wake's trust holds.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import * as files from "../src/server/files.ts";
import { suspend } from "../src/server/people.ts";
import { deliverSecrets } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
const who = new Map<string, Actor>();
const as = (h: string) => who.get(h)!;
const id = (h: string) => as(h).memberId;

const RUN = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
/** The leads channel: restricted or not, and who may post there besides owners and admins (default: every member). */
const LEADS = (o: { restricted?: boolean; post?: string[]; admin?: string[] } = {}) =>
  `schema: 1\nid: ch_leads\ntitle: Leads\n${RUN}${o.restricted || o.post || o.admin ? "access:\n" : ""}${o.restricted ? "  restricted: true\n" : ""}`
  + `${o.post || o.admin ? "  grants:\n" : ""}${o.post ? `    post: [${o.post.join(", ")}]\n` : ""}${o.admin ? `    admin: [${o.admin.join(", ")}]\n` : ""}`;
const EVERYONE_BUT_CAROL = ["member:bob", "member:dave", "kind:agent"];
const EVERYONE_BUT_DAVE = ["member:bob", "member:carol", "kind:agent"];

async function apply(f: Record<string, string | null>) {
  const d = await createDraft(env.ctx, id("ada"), f, "lead trust test");
  await mergeDraft(env.ctx, { memberId: id("ada"), sessionKind: "cli" }, d.id, d.version, d.diff_hash);
}
const leads = (o: Parameters<typeof LEADS>[0] = {}) => apply({ "channels/leads/channel.yaml": LEADS(o) });
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const offer = (agent: string) => w.offer(env.ctx, id(agent), null, false, "lead");
// As `authenticate` makes it: the claim's thread's channel decides whether its role is capped (ADR 0013).
const claimant = (agent: string, o: w.Offer): Actor => ({ memberId: id(agent), sessionKind: "claim", claimId: o.claim_id, claimChannel: "ch_leads" });
async function wake(agent: string): Promise<w.Offer> {
  const o = await offer(agent);
  if (!o) throw new Error(`no lead offer for ${agent}`);
  await w.claim(env.ctx, claimant(agent, o), o.thread.id);
  return o;
}
const idle = (agent: string, o: w.Offer) => w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
const beat = async (agent: string, o: w.Offer, ack?: string) => (await w.heartbeat(env.ctx, id(agent), [{ claim_id: o.claim_id, ...(ack ? { ack_message_id: ack } : {}) }])).claims[0]!;
const trustOf = async (cid: string) => (await env.sql<{ lead_trust: { authors: string[] } }[]>`select lead_trust from claims where id = ${cid}`)[0]!.lead_trust;
const doc = (h: string, path: string, text: string, base: string | null = "HEAD") => content.writeDoc(env.ctx, as(h), { path, text, base_rev: base });
const yaml = (o: { title?: string; goal: string; lead: string; extra?: string }) => `title: ${o.title ?? "P"}\ngoal: ${o.goal}\nlead: ${o.lead}\n${o.extra ?? ""}`;
async function project(slug: string, lead: string, goal = `Goal of ${slug}.`): Promise<string> {
  await doc("ada", `projects/${slug}/project.yaml`, yaml({ title: `Project ${slug}`, goal, lead }), null);
  return (await content.getProject(env.ctx, as("ada"), slug)).lead_thread!;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  who.set("ada", env.actor("ada"));
  const snap0 = await active(env.ctx);
  await apply({
    "people/members/bob.yaml": "id: mb_ltbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/carol.yaml": "id: mb_ltcarol\nname: Carol\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/dave.yaml": "id: mb_ltdave\nname: Dave\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/boss.yaml": "id: mb_ltboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "people/members/mira.yaml": "id: mb_ltmira\nname: Mira\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "channels/leads/channel.yaml": LEADS(),
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
  });
  const snap = await active(env.ctx);
  for (const h of ["bob", "carol", "dave", "boss", "mira", "claude"]) who.set(h, { memberId: snap.byHandle.get(h)!, sessionKind: "cli" });
  for (const m of ["claude", "boss", "mira"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterEach(async () => {
  w.heartbeatHooks.between = undefined;
  // Each test starts from a quiet lane: earlier projects are retired (in the projection) and their wakes ended.
  await quiet();
  await env.sql`update projects set retired = true`;
});
afterAll(() => env.close());

/** End every live wake and pause none: each test starts from a quiet lane. */
async function quiet() {
  for (const c of await env.sql<{ id: string }[]>`select id from claims where kind = 'lead' and status <> 'ended'`) {
    await env.sql.begin((t) => w.endClaim(t as never, c.id, "lead_idle"));
  }
}

describe("the trust rule for files (I4: restricted leads channel, admin agent boss, member Bob, admin Ada)", () => {
  test("(a) Bob's lead.md, written before the project existed, never reaches boss's first prompt", async () => {
    await leads({ restricted: true });
    await doc("bob", "projects/ta/lead.md", "BOB-PLANTED-NOTES\n", null);
    await project("ta", "boss");
    const o = await wake("boss");
    expect(o.prompt).not.toContain("BOB-PLANTED-NOTES");
    expect(o.prompt).toContain("`projects/ta/lead.md`: its last writer may not post in leads now.");
    expect(o.prompt).toContain("Goal of ta.");
    await idle("boss", o);
  });

  test("(b) a retired project.yaml restored by Bob vouches for nothing; a restore by Ada does", async () => {
    await leads({ restricted: true });
    const lt = await project("tb", "boss");
    // Bob replaces the whole file, keeping its lead and owner (no assignment check): allowed by the path rules.
    await doc("bob", "projects/tb/project.yaml", yaml({ goal: "BOB-GOAL", lead: "boss" }));
    const bobs = (await content.readDoc(env.ctx, as("ada"), "projects/tb/project.yaml")).rev;
    const o = await wake("boss");
    expect(o.thread.id).toBe(lt);
    expect(o.prompt).not.toContain("BOB-GOAL");
    expect(o.prompt).toContain("`projects/tb/project.yaml` (its title, goal and lead_prompt): its last writer may not post in leads now.");
    await idle("boss", o);
    await content.deleteDoc(env.ctx, as("ada"), "projects/tb/project.yaml");
    // Restoring it as the server holds it assigns nobody anything (ADR 0009, I-0): Bob may, and his save vouches for
    // nothing, so its goal never reaches boss.
    await content.restoreDoc(env.ctx, as("bob"), { path: "projects/tb/project.yaml", rev: String(bobs) });
    await content.leadMessage(env.ctx, as("ada"), "tb", "Restored by Bob.");
    const mid = await wake("boss");
    expect(mid.prompt).not.toContain("BOB-GOAL");
    await idle("boss", mid);
    await content.deleteDoc(env.ctx, as("ada"), "projects/tb/project.yaml");
    await content.restoreDoc(env.ctx, as("ada"), { path: "projects/tb/project.yaml", rev: String(bobs) });
    await content.leadMessage(env.ctx, as("ada"), "tb", "Back again.");
    const again = await wake("boss");
    expect(again.prompt).toContain("BOB-GOAL");
    await idle("boss", again);
  });

  test("(c) Ada's whole-file write over Bob's goal vouches for it; her append or patch is refused", async () => {
    await leads();
    await project("tc", "mira");
    await doc("bob", "projects/tc/project.yaml", yaml({ goal: "BOB-GOAL", lead: "mira", extra: "lead_prompt: BOB-PROMPT\n" }));
    await leads({ restricted: true });
    await doc("ada", "projects/tc/project.yaml", yaml({ goal: "BOB-GOAL", lead: "boss", extra: "lead_prompt: BOB-PROMPT\n" }));
    const o = await wake("boss");
    expect(o.prompt).toContain("BOB-GOAL");
    expect(o.prompt).toContain("BOB-PROMPT");
    for (const p of [
      () => content.appendDoc(env.ctx, as("ada"), { path: "projects/tc/project.yaml", text: "lead_effort: high\n" }),
      () => content.patchDoc(env.ctx, as("ada"), { path: "projects/tc/project.yaml", find: "BOB-GOAL", replace: "ADA-GOAL" }),
      () => content.appendDoc(env.ctx, as("boss"), { path: "projects/tc/lead.md", text: "more\n" }),
    ]) {
      const e = await fails(p());
      expect(e.status).toBe(409);
      expect(code(e)).toBe("whole_file_required");
    }
    await idle("boss", o);
  });

  test("(d) a stale-base write over a concurrent lead.md edit is refused, not merged, by doc-write and by batch", async () => {
    await leads({ restricted: true });
    await project("td", "boss");
    const base = (await doc("ada", "projects/td/lead.md", "line one\nline two\nline three\n", null)).rev;
    await doc("bob", "projects/td/lead.md", "line one\nline two\nline three\nBOB-LINE\n", String(base));
    for (const p of [
      () => doc("ada", "projects/td/lead.md", "ADA-LINE\nline one\nline two\nline three\n", String(base)),
      () => content.writeBatch(env.ctx, as("ada"), { files: { "projects/td/lead.md": { text: "ADA-LINE\nline one\nline two\nline three\n", base: `r${base}` } } }),
    ]) {
      const e = await fails(p());
      expect(e.status).toBe(409);
      expect(code(e)).toBe("stale_base");
    }
    // A stale base whose file did not change since is no merge, and is allowed.
    await doc("ada", "projects/td/project.yaml", yaml({ goal: "Still td.", lead: "boss" }), String(base));
  });

  test("(e) Bob's posts from before the channel was restricted are left out of boss's first prompt; Ada's are kept", async () => {
    await leads();
    const lt = await project("te", "mira");
    await w.reply(env.ctx, as("bob"), lt, "BOB-OLD-POST");
    await w.reply(env.ctx, as("ada"), lt, "ADA-OLD-POST");
    await leads({ restricted: true });
    await doc("ada", "projects/te/project.yaml", yaml({ goal: "Goal of te.", lead: "boss" }));
    const o = await wake("boss");
    expect(o.prompt).toContain("ADA-OLD-POST");
    expect(o.prompt).not.toContain("BOB-OLD-POST");
    expect(o.prompt).toContain("(1 message left out: their authors may not post in leads)");
    await idle("boss", o);
  });

  test("(f) the lead's own lead.md and posts are always kept", async () => {
    await leads({ restricted: true });
    const lt = await project("tf", "boss");
    const o = await wake("boss");
    await content.writeDoc(env.ctx, claimant("boss", o), { path: "projects/tf/lead.md", text: "BOSS-NOTES\n" });
    await w.reply(env.ctx, claimant("boss", o), lt, "BOSS-POST");
    await w.exitThread(env.ctx, claimant("boss", o), lt, { exit: "too_long" });
    await content.leadMessage(env.ctx, as("ada"), "tf", "Fresh start.");
    const fresh = await wake("boss");
    expect(fresh.continuation).toBeUndefined();
    expect(fresh.prompt).toContain("BOSS-NOTES");
    expect(fresh.prompt).toContain("BOSS-POST");
    await idle("boss", fresh);
  });

  test("(g) a follow-up from someone who lost post between posting and delivery is not delivered, and wakes nobody", async () => {
    await leads();
    const lt = await project("tg", "claude");
    const o = await wake("claude");
    await w.reply(env.ctx, as("carol"), lt, "CAROL-LATE");
    await leads({ post: EVERYONE_BUT_CAROL });
    expect((await beat("claude", o)).follow_ups).toEqual([]);
    await idle("claude", o);
    expect(await offer("claude")).toBeNull();
  });

  test("(h) a member-agent lead in an unrestricted channel keeps every member's text", async () => {
    await leads();
    const lt = await project("th", "claude");
    await doc("bob", "projects/th/lead.md", "BOB-NOTES\n", null);
    await w.reply(env.ctx, as("bob"), lt, "BOB-POST");
    const o = await wake("claude");
    expect(o.prompt).toContain("BOB-NOTES");
    expect(o.prompt).toContain("BOB-POST");
    expect(o.prompt).not.toContain("## Left out");
    await idle("claude", o);
  });

  test("(i) eleven untrusted posts, then one trusted: the trusted one is delivered, and wakes the lead", async () => {
    await leads({ post: EVERYONE_BUT_CAROL });
    const lt = await project("ti", "claude");
    const o = await wake("claude");
    const flood = async () => {
      for (let i = 0; i < 11; i++) {
        await env.sql`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body)
          values (${`ms_01tiflood${String(Date.now()).slice(-6)}${i}`.padEnd(29, "0")}, ${lt}, 'member', ${id("carol")}, 'trusted', 'post', ${`CAROL-${i}`})`;
        await Bun.sleep(2);
      }
      return w.reply(env.ctx, as("ada"), lt, "ADA-AFTER-FLOOD");
    };
    const m = await flood();
    expect((await beat("claude", o)).follow_ups.map((f) => f.body)).toEqual(["ADA-AFTER-FLOOD"]);
    await beat("claude", o, m.id);
    await idle("claude", o);
    await flood();
    const next = await wake("claude");
    expect(next.continuation?.prompt).toContain("ADA-AFTER-FLOOD");
    expect(next.continuation?.prompt).not.toContain("CAROL-");
    await idle("claude", next);
  });

  test("(j) a wake pairs S's bytes with S's author, never a later commit's", async () => {
    await leads({ restricted: true });
    await project("tj", "boss");
    const sha = async () => (await env.sql<{ head_sha: string }[]>`select head_sha from projects where slug = 'tj'`)[0]!.head_sha;
    await doc("ada", "projects/tj/lead.md", "ADA-NOTES\n", null);
    const ada1 = await sha();
    await doc("bob", "projects/tj/lead.md", "BOB-NOTES\n");
    const bob1 = await sha();
    await doc("ada", "projects/tj/lead.md", "ADA-NOTES-2\n");
    // Built between Ada's commit and its projection: the wake reads Bob's S and leaves his bytes out.
    await env.sql`update projects set head_sha = ${bob1} where slug = 'tj'`;
    const o1 = await wake("boss");
    expect(o1.prompt).not.toContain("BOB-NOTES");
    expect(o1.prompt).not.toContain("ADA-NOTES-2");
    expect(o1.prompt).toContain("`projects/tj/lead.md`: its last writer may not post in leads now.");
    await w.exitThread(env.ctx, claimant("boss", o1), o1.thread.id, { exit: "too_long" });
    // And an earlier, trusted S is not wrongly left out.
    await env.sql`update projects set head_sha = ${ada1} where slug = 'tj'`;
    await content.leadMessage(env.ctx, as("ada"), "tj", "Again.");
    const o2 = await wake("boss");
    expect(o2.prompt).toContain("ADA-NOTES\n");
    expect(o2.prompt).not.toContain("BOB-NOTES");
    await idle("boss", o2);
  });

  test("(k) the root alone wakes a lead, and a new lead after a lead: change; nothing else does until a trusted post", async () => {
    await leads();
    const lt = await project("tk", "claude");
    const o = await wake("claude");
    expect(o.thread.id).toBe(lt);
    await idle("claude", o);
    expect(await offer("claude")).toBeNull();
    await doc("ada", "projects/tk/project.yaml", yaml({ goal: "Goal of tk.", lead: "mira" }));
    const m = await wake("mira");
    expect(m.thread.id).toBe(lt);
    await w.reply(env.ctx, claimant("mira", m), lt, "Mira's own note.");
    await idle("mira", m);
    expect(await offer("mira")).toBeNull();
    await w.reply(env.ctx, as("bob"), lt, "A trusted post.");
    const again = await wake("mira");
    expect(again.continuation?.prompt).toContain("A trusted post.");
    await idle("mira", again);
  });
});

describe("provenance: a file's last writer at S", () => {
  test("a batch that leaves lead.md unchanged, a delete and recreate, a null-author commit and a removed member", async () => {
    await leads({ restricted: true });
    await project("pv", "boss");
    const repo = await content.workspace(env.ctx);
    const writer = async () => (await repo.lastWriter("projects/pv/lead.md", await repo.head()))?.author_id ?? null;
    await doc("ada", "projects/pv/lead.md", "ADA\n", null);
    await content.writeBatch(env.ctx, as("bob"), { files: { "projects/pv/other.md": { text: "x\n", base: null } } });
    expect(await writer()).toBe(id("ada"));
    await content.deleteDoc(env.ctx, as("bob"), "projects/pv/lead.md");
    await doc("bob", "projects/pv/lead.md", "BOB-RECREATED\n", null);
    expect(await writer()).toBe(id("bob"));
    const seeded = await repo.write({ "projects/pv/lead.md": "SEEDED\n" }, { handle: "seed", id: null }, "Seed");
    await content.writeDoc(env.ctx, as("ada"), { path: "projects/pv/tasks.yaml", text: "tasks: []\n" }); // re-project S past the seed commit
    expect(seeded.sha).toBeTruthy();
    expect(await writer()).toBeNull();
    const o = await wake("boss");
    expect(o.prompt).not.toContain("SEEDED");
    await idle("boss", o);
    // A writer who is no longer a member is untrusted, though they once were an admin.
    await apply({ "people/members/temp.yaml": "id: mb_lttemp\nname: Temp\nkind: human\nrole: admin\n" });
    const temp: Actor = { memberId: (await active(env.ctx)).byHandle.get("temp")!, sessionKind: "cli" };
    await content.writeDoc(env.ctx, temp, { path: "projects/pv/lead.md", text: "TEMP-NOTES\n", base_rev: "HEAD" });
    await apply({ "people/members/temp.yaml": null });
    await content.leadMessage(env.ctx, as("ada"), "pv", "Read your notes.");
    await env.sql`update claims set end_reason = 'lead_fresh' where id = ${o.claim_id}`;
    const fresh = await wake("boss");
    expect(fresh.prompt).not.toContain("TEMP-NOTES");
    await idle("boss", fresh);
  });
});

describe("a continuation only while its trust holds (I4b)", () => {
  test("a member-agent lead's parked conversation with Bob's text is not continued once it is an admin in a restricted channel", async () => {
    await leads();
    const lt = await project("c1", "mira");
    await w.reply(env.ctx, as("bob"), lt, "BOB-TEXT");
    const o = await wake("mira");
    expect(o.prompt).toContain("BOB-TEXT");
    await idle("mira", o);
    const mira = (await active(env.ctx)).files["people/members/mira.yaml"]!;
    await apply({ "channels/leads/channel.yaml": LEADS({ restricted: true }), "people/members/mira.yaml": mira.replace("role: member", "role: admin") });
    try {
      await content.leadMessage(env.ctx, as("ada"), "c1", "Admin now.");
      const next = await wake("mira");
      expect(next.continuation).toBeUndefined();
      expect(next.prompt).not.toContain("BOB-TEXT");
      await idle("mira", next);
    } finally {
      await apply({ "channels/leads/channel.yaml": LEADS(), "people/members/mira.yaml": mira });
    }
  });

  test("a contributor who loses post between two wakes makes the next one fresh, without their post", async () => {
    await leads();
    const lt = await project("c2", "claude");
    await w.reply(env.ctx, as("carol"), lt, "CAROL-TEXT");
    const o = await wake("claude");
    await idle("claude", o);
    await leads({ post: EVERYONE_BUT_CAROL });
    await w.reply(env.ctx, as("ada"), lt, "Next.");
    const next = await wake("claude");
    expect(next.continuation).toBeUndefined();
    expect(next.prompt).not.toContain("CAROL-TEXT");
    await idle("claude", next);
  });

  test("R3: Dave rewrites the goal between wakes; he is a recorded author with a new step; once he loses post the next wake is fresh", async () => {
    await leads();
    const lt = await project("c3", "claude");
    const o = await wake("claude");
    await idle("claude", o);
    await doc("dave", "projects/c3/project.yaml", yaml({ title: "Project c3", goal: "DAVE-GOAL", lead: "claude" }));
    await w.reply(env.ctx, as("ada"), lt, "Goal changed.");
    const next = await wake("claude");
    expect(next.continuation?.after).toBe(o.claim_id);
    expect(next.step).not.toBe(o.step);
    expect(next.prompt).toContain("DAVE-GOAL");
    expect((await trustOf(next.claim_id)).authors).toContain(id("dave"));
    await idle("claude", next);
    await leads({ post: EVERYONE_BUT_DAVE });
    await w.reply(env.ctx, as("ada"), lt, "Dave left.");
    const after = await wake("claude");
    expect(after.continuation).toBeUndefined();
    expect(after.prompt).not.toContain("DAVE-GOAL");
    await idle("claude", after);
  });

  test("R3: Carol suspended between two wakes' heartbeat transactions: her pending post is not delivered, and a wake she fed ends", async () => {
    await leads();
    const q1 = await project("c4a", "claude");
    const q2 = await project("c4b", "claude");
    await w.reply(env.ctx, as("carol"), q2, "CAROL-IN-PROMPT");
    const o1 = await wake("claude");
    const o2 = await wake("claude");
    const second = o1.thread.id === q2 ? o1 : o2;
    const first = second === o1 ? o2 : o1;
    expect(first.thread.id).toBe(q1);
    expect(second.prompt).toContain("CAROL-IN-PROMPT");
    await w.reply(env.ctx, as("carol"), q2, "CAROL-PENDING");
    w.heartbeatHooks.between = () => suspend(env.ctx, as("ada"), "carol", true);
    try {
      const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: first.claim_id }, { claim_id: second.claim_id }]);
      expect(hb.claims[0]).toMatchObject({ claim_status: "active" });
      expect(hb.claims[1]).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true, follow_ups: [] });
    } finally {
      w.heartbeatHooks.between = undefined;
      await suspend(env.ctx, as("ada"), "carol", false);
    }
    await idle("claude", first);
  });

  test("R3: Carol suspended between transactions, not yet an author: her pending post is not delivered", async () => {
    await leads();
    const q1 = await project("c5a", "claude");
    const q2 = await project("c5b", "claude");
    const o1 = await wake("claude");
    const o2 = await wake("claude");
    const second = o1.thread.id === q2 ? o1 : o2;
    const first = second === o1 ? o2 : o1;
    expect(first.thread.id).toBe(q1);
    await w.reply(env.ctx, as("carol"), q2, "CAROL-PENDING");
    w.heartbeatHooks.between = () => suspend(env.ctx, as("ada"), "carol", true);
    try {
      const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: first.claim_id }, { claim_id: second.claim_id }]);
      expect(hb.claims[1]).toMatchObject({ claim_status: "active", follow_ups: [] });
    } finally {
      w.heartbeatHooks.between = undefined;
      await suspend(env.ctx, as("ada"), "carol", false);
    }
    await idle("claude", first);
    await idle("claude", second);
  });

  test("R5: project.yaml's bytes unchanged while its writer gains post: the rendered inputs and the step change", async () => {
    await leads({ post: EVERYONE_BUT_CAROL });
    const lt = await project("c6", "claude");
    await doc("carol", "projects/c6/project.yaml", yaml({ title: "Project c6", goal: "CAROL-GOAL", lead: "claude" }));
    const o = await wake("claude");
    expect(o.prompt).not.toContain("CAROL-GOAL");
    await idle("claude", o);
    await leads();
    await w.reply(env.ctx, as("ada"), lt, "Carol may post now.");
    const next = await wake("claude");
    expect(next.continuation?.after).toBe(o.claim_id);
    expect(next.step).not.toBe(o.step);
    expect(next.prompt).toContain("CAROL-GOAL");
    await idle("claude", next);
  });

  test("R5: posts between offer and activation, and mid-wake, are delivered in order and seen; M2's author is recorded at delivery", async () => {
    await leads();
    const lt = await project("c7", "claude");
    await w.reply(env.ctx, as("ada"), lt, "M1");
    const o = (await offer("claude"))!;
    expect(o.prompt).toContain("M1");
    const m2 = await w.reply(env.ctx, as("dave"), lt, "M2");
    await w.claim(env.ctx, claimant("claude", o), lt);
    await Bun.sleep(5); // follow-ups come in message-ID order, and IDs minted in one millisecond may sort either way
    const m3 = await w.reply(env.ctx, as("ada"), lt, "M3");
    const hb = await beat("claude", o);
    expect(hb.follow_ups.map((f) => f.body)).toEqual(["M2", "M3"]);
    expect((await trustOf(o.claim_id)).authors).toContain(id("dave"));
    await beat("claude", o, m2.id);
    await beat("claude", o, m3.id);
    await idle("claude", o);
    expect(await offer("claude")).toBeNull();
  });

  test("R2: Carol's follow-up read mid-wake, then she loses post: the next wake is fresh without her post", async () => {
    await leads();
    const lt = await project("c8", "claude");
    const o = await wake("claude");
    const m = await w.reply(env.ctx, as("carol"), lt, "CAROL-FOLLOW");
    expect((await beat("claude", o)).follow_ups.map((f) => f.body)).toEqual(["CAROL-FOLLOW"]);
    await beat("claude", o, m.id);
    await idle("claude", o);
    await leads({ post: EVERYONE_BUT_CAROL });
    await w.reply(env.ctx, as("ada"), lt, "Next.");
    const next = await wake("claude");
    expect(next.continuation).toBeUndefined();
    expect(next.prompt).not.toContain("CAROL-FOLLOW");
    await idle("claude", next);
  });

  test("R2: a wake holding Bob's text, its agent promoted and the channel restricted in one change: before activation and during a wake", async () => {
    const mira = (await active(env.ctx)).files["people/members/mira.yaml"]!;
    for (const phase of ["offered", "active"] as const) {
      await leads();
      const slug = `c9${phase[0]}`;
      const lt = await project(slug, "mira");
      await w.reply(env.ctx, as("bob"), lt, "BOB-TEXT");
      const o = (await offer("mira"))!;
      expect(o.prompt).toContain("BOB-TEXT");
      if (phase === "active") await w.claim(env.ctx, claimant("mira", o), lt);
      await apply({ "channels/leads/channel.yaml": LEADS({ restricted: true }), "people/members/mira.yaml": mira.replace("role: member", "role: admin") });
      try {
        if (phase === "offered") {
          expect(code(await fails(w.claim(env.ctx, claimant("mira", o), lt)))).toBe("offer_lapsed");
          expect((await env.sql`select end_reason from claims where id = ${o.claim_id}`)[0]!["end_reason"]).toBe("lead_revoked");
        } else {
          expect(await beat("mira", o)).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true });
        }
        const retry = (await offer("mira"))!;
        expect(retry.thread.id).toBe(lt);
        expect(retry.continuation).toBeUndefined();
        expect(retry.prompt).not.toContain("BOB-TEXT");
        await w.claim(env.ctx, claimant("mira", retry), lt);
        await idle("mira", retry);
      } finally {
        await apply({ "channels/leads/channel.yaml": LEADS(), "people/members/mira.yaml": mira });
      }
    }
  });

  test("in the ordinary case, with nothing changed, the conversation continues", async () => {
    await leads();
    const lt = await project("c10", "claude");
    const o = await wake("claude");
    await idle("claude", o);
    await w.reply(env.ctx, as("bob"), lt, "Carry on.");
    const next = await wake("claude");
    expect(next.continuation?.after).toBe(o.claim_id);
    expect(next.step).toBe(o.step);
    await idle("claude", next);
  });
});

describe("no stored text reaches a prompt except through the trust rule (I5)", () => {
  test("with an untrusted project.yaml, neither the root body nor any title appears", async () => {
    await leads();
    await project("i5a", "claude", "ROOT-GOAL");
    await doc("carol", "projects/i5a/project.yaml", yaml({ title: "CAROL-TITLE", goal: "CAROL-GOAL", lead: "claude" }));
    await leads({ post: EVERYONE_BUT_CAROL });
    const o = await wake("claude");
    for (const text of ["ROOT-GOAL", "CAROL-TITLE", "CAROL-GOAL", "Lead: Project i5a"]) expect(o.prompt).not.toContain(text);
    expect(o.thread.title).toBe("Lead: i5a");
    expect(o.prompt).toContain("# Mue lead thread");
    await idle("claude", o);
  });

  test("a thread renamed by Bob before Ada assigns boss keeps Bob's title out of the prompt, the continuation and the offer", async () => {
    await leads({ admin: ["member:bob"] });
    const lt = await project("i5b", "claude");
    await w.renameThread(env.ctx, as("bob"), lt, "BOB-RENAMED");
    await leads({ restricted: true });
    await doc("ada", "projects/i5b/project.yaml", yaml({ title: "Project i5b", goal: "Goal.", lead: "boss" }));
    const o = await wake("boss");
    expect(o.prompt).not.toContain("BOB-RENAMED");
    expect(o.thread.title).not.toContain("BOB-RENAMED");
    await idle("boss", o);
    await content.leadMessage(env.ctx, as("ada"), "i5b", "More.");
    const next = await wake("boss");
    expect(next.continuation?.prompt).not.toContain("BOB-RENAMED");
    expect(next.prompt).not.toContain("BOB-RENAMED");
    await idle("boss", next);
  });
});

describe("files and secrets for a lead claim (I11)", () => {
  const upload = async (h: string, lt: string, body: string) => {
    const f = await files.upload(env.ctx, as(h), { name: `${h}.txt`, mime: "text/plain", bytes: new TextEncoder().encode(`${h} file`), target: lt });
    await w.reply(env.ctx, as(h), lt, body, false, [f.id]);
    return f.id;
  };

  test("a trusted file reaches an offered and an active wake; an untrusted uploader's never does; secrets are refused", async () => {
    await quiet();
    await leads();
    const lt = await project("f1", "claude");
    const ada = await upload("ada", lt, "Ada's file.");
    const carol = await upload("carol", lt, "Carol's file.");
    await leads({ post: EVERYONE_BUT_CAROL });
    const o = (await offer("claude"))!;
    expect((o.files ?? []).map((f) => f.id)).toEqual([ada]);
    expect((await files.forClaim(env.ctx, id("claude"), o.claim_id, ada)).id).toBe(ada);
    expect(code(await fails(files.forClaim(env.ctx, id("claude"), o.claim_id, carol)))).toBe("not_found");
    await w.claim(env.ctx, claimant("claude", o), lt);
    expect((await files.forClaim(env.ctx, id("claude"), o.claim_id, ada)).id).toBe(ada);
    const s = await fails(deliverSecrets(env.ctx, id("claude"), o.claim_id));
    expect(s.status).toBe(403);
    // After the lease expires, nothing.
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${o.claim_id}`;
    expect(code(await fails(files.forClaim(env.ctx, id("claude"), o.claim_id, ada)))).toBe("not_found");
    await env.sql`update claims set lease_until = now() + interval '5 minutes' where id = ${o.claim_id}`;
    // After the project gets another lead, nothing.
    await doc("ada", "projects/f1/project.yaml", yaml({ title: "Project f1", goal: "Goal of f1.", lead: "mira" }));
    expect(code(await fails(files.forClaim(env.ctx, id("claude"), o.claim_id, ada)))).toBe("not_found");
    await leads();
  });
});

describe("a heartbeat orders with a configuration change (I3)", () => {
  const AFTER = "PRIVATE POST CREATED AFTER READ REVOCATION";
  /** Backends of this test's database waiting on a lock. */
  const waiting = async () => Number((await env.sql<{ n: string }[]>`
    select count(*) n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)[0]!.n);
  async function until(cond: () => Promise<boolean>) {
    for (let i = 0; i < 1000; i++) {
      if (await cond()) return;
      await Bun.sleep(5);
    }
    throw new Error("timed out");
  }
  /** A live wake of Mira's on a fresh project, with a read cursor row for its heartbeat's ack to wait on. */
  async function liveWake(slug: string) {
    await quiet();
    await leads();
    const lt = await project(slug, "mira");
    const o = await wake("mira");
    const m = await w.reply(env.ctx, as("ada"), lt, "Before the change.");
    expect((await beat("mira", o)).follow_ups.map((f) => f.body)).toEqual(["Before the change."]);
    await beat("mira", o, m.id);
    return { lt, o, ack: m.id };
  }

  test("sequential: a wake whose agent lost read and post ends at its next beat, with nothing handed to it", async () => {
    const { lt, o } = await liveWake("hb-seq");
    await leads({ restricted: true });
    await w.reply(env.ctx, as("ada"), lt, AFTER);
    expect(await beat("mira", o)).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true, follow_ups: [] });
    await leads();
  });

  test("concurrent: a revocation tried mid-beat never lets a post made after it reach the beat", async () => {
    const { lt, o, ack } = await liveWake("hb-race");
    // Hold the claim's read cursor row, so the beat stops after admission, at its ack.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = env.sql.begin(async (t) => {
      await t`select 1 from thread_reads where reader_id = ${o.claim_id} for update`;
      locked();
      await gate;
    });
    await held;
    const hb = w.heartbeat(env.ctx, id("mira"), [{ claim_id: o.claim_id, ack_message_id: ack }]);
    await until(async () => (await waiting()) >= 1);
    // The agent loses read and post while the beat is in flight.
    let applied = false;
    const revoke = leads({ restricted: true }).then(() => { applied = true; });
    await until(async () => applied || (await waiting()) >= 2);
    if (applied) {
      // The revocation committed under the beat: a post made now must not be handed to it.
      await w.reply(env.ctx, as("ada"), lt, AFTER);
      release();
    } else {
      // The revocation waits for the beat; the post comes after both.
      release();
      await hb;
      await revoke;
      await w.reply(env.ctx, as("ada"), lt, AFTER);
    }
    await holder;
    const r = (await hb).claims[0]!;
    await revoke;
    expect(r.follow_ups.map((f) => f.body)).not.toContain(AFTER);
    if (r.claim_status === "ended") expect(r).toMatchObject({ end_reason: "lead_revoked", cancel: true, follow_ups: [] });
    else expect(r.claim_status).toBe("active");
    // Either way the next beat ends the wake, and hands it nothing.
    expect(await beat("mira", o)).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true, follow_ups: [] });
    await leads();
  });
});
