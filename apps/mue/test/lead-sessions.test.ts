// Leads as long-running sessions: a project starts from one prompt, a channel and an agent; a
// lead that cannot wake says why on its project; a lead sets its own timer and wakes in the same conversation; with no
// template, the built-in `default` lead prompt applies.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { createLeadTemplate } from "../src/server/leads-admin.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const leadOffer = (agent = "claude") => w.offer(env.ctx, id(agent), null, false, "lead");
const RUN = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "lead sessions test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

/** The wrapper's side of a wake: activate it, then its run goes idle. */
async function wakeAndIdle(agent = "claude") {
  const o = (await leadOffer(agent))!;
  await w.claim(env.ctx, { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
  await w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
  return o;
}

const host = (agent: string, advert: Record<string, unknown> = { workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] }, seen = "now()") =>
  env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id(agent)}, ${env.sql.json({ capacity: 1, scripts: false, ...advert } as never)}, ${env.sql.unsafe(seen)})
          on conflict (id) do update set adverts = excluded.adverts, last_seen_at = excluded.last_seen_at, draining_at = null`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    // `leads` runs its leads; `talk` does not (no process.run).
    "channels/leads/channel.yaml": `schema: 1\nid: ch_leads\ntitle: Leads\n${RUN}`,
    "channels/talk/channel.yaml": "schema: 1\nid: ch_talk\ntitle: Talk\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "people/members/bob.yaml": "id: mb_lsbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
  });
  await host("claude");
  await host("codex");
});
afterAll(() => env.close());

describe("starting a project", () => {
  test("one prompt is enough: the title and short name come from it, the creator owns it, and the built-in lead leads", async () => {
    expect(env.snap.leadTemplates.get("default")).toMatchObject({ builtin: true, title: "Lead" });
    const p = await content.createProject(env.ctx, ada, { goal: "# Improve **security**\nNo critical findings open.", lead: "claude" });
    expect(p).toMatchObject({ slug: "improve-security", title: "Improve security", owner_id: ada.memberId, lead: "claude", lead_template: { name: "default", missing: false }, lead_problem: null });
    const again = await content.createProject(env.ctx, ada, { goal: "Improve security", lead: "claude" });
    expect(again.slug).toBe("improve-security-2");
    // Its lead wakes on the built-in prompt: how Mue works, what it follows, how it reports.
    const o = (await leadOffer())!;
    expect(o.prompt).toContain("## Role: Lead (`default`)");
    expect(o.prompt).toContain("## How Mue works");
    expect(o.prompt).toContain("No critical findings open.");
    await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "host_terminating" });
    // A project with no lead is a goal and nothing runs.
    expect(await content.createProject(env.ctx, ada, { goal: "Just a note to self." })).toMatchObject({ slug: "just-a-note-to-self", lead: null, lead_thread: null, lead_problem: null });
    expect(code(await fails(content.createProject(env.ctx, ada, { goal: "  " })))).toBe("missing_field");
  });

  test("a default.md in the configuration replaces the built-in lead", async () => {
    await createLeadTemplate(env.ctx, ada, "default", { title: "House lead", description: "Ours.", prompt: "You lead the house way.", model: null, effort: null });
    env.snap = await active(env.ctx);
    expect(env.snap.leadTemplates.get("default")).toMatchObject({ title: "House lead" });
    expect(env.snap.leadTemplates.get("default")!.builtin).toBeUndefined();
    expect(code(await fails(createLeadTemplate(env.ctx, ada, "default", { title: "Again", description: "x", prompt: "y", model: null, effort: null })))).toBe("template_exists");
    await apply({ "policies/leads/default.md": null as unknown as string });
  });

  test("titles and short names", () => {
    expect(content.titleFromGoal("\n\n- Ship the *onboarding* flow.\nDone when…")).toBe("Ship the onboarding flow");
    expect(content.titleFromGoal("A very long first line that goes on and on about everything the project should ever do for us")).toBe("A very long first line that goes on and on about everything…");
    expect(content.slugFromTitle("Améliorer la sécurité!")).toBe("ameliorer-la-securite");
    expect(content.slugFromTitle("!!!")).toBe("project");
    expect(content.slugFromTitle("Keep the team's PRs moving: blockers and approvals, as they…")).toBe("keep-the-teams-prs-moving-blockers-and");
    expect(content.slugFromTitle("Supercalifragilisticexpialidocious-and-more-of-the-same")).toBe("supercalifragilisticexpialidocious-and");
  });
});

describe("a lead that cannot wake says why", () => {
  test("its lead channel has no run settings", async () => {
    const p = await content.createProject(env.ctx, ada, { slug: "norun", goal: "G.", lead: "claude", lead_channel: "talk" });
    expect(p.lead_problem).toMatchObject({ code: "no_run" });
    expect(p.lead_problem!.text).toContain("#talk has no run settings");
    expect((await content.listProjects(env.ctx, ada)).find((x) => x.slug === "norun")!.lead_problem).toMatchObject({ code: "no_run" });
    // Never offered: whatever else claude leads may wake, this one cannot.
    for (let o = await leadOffer(); o; o = await leadOffer()) {
      expect(o.thread.id).not.toBe(p.lead_thread);
      await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
      await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
    }
  });

  test("its agent's wrapper is missing, offline, draining, or does not offer the run or workspace", async () => {
    await content.createProject(env.ctx, ada, { slug: "wrap", goal: "G.", lead: "codex" });
    const problem = async () => (await content.getProject(env.ctx, ada, "wrap")).lead_problem?.code ?? null;
    await env.sql`delete from hosts where member_id = ${id("codex")}`;
    expect(await problem()).toBe("no_wrapper");
    await host("codex", undefined, "now() - interval '10 minutes'");
    expect(await problem()).toBe("wrapper_offline");
    await host("codex", { workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-haiku-5-5", efforts: ["low"] }] });
    expect(await problem()).toBe("run_not_offered");
    await host("codex", { workspaces: ["elsewhere"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] });
    expect(await problem()).toBe("workspace_not_offered");
    await host("codex");
    await env.sql`update hosts set draining_at = now() where member_id = ${id("codex")}`;
    expect(await problem()).toBe("wrapper_draining");
    await host("codex");
    expect(await problem()).toBeNull();
    // A person who leads never runs, so nothing is wrong.
    expect((await content.createProject(env.ctx, ada, { slug: "human", goal: "G.", lead: "ada" })).lead_problem).toBeNull();
    await wakeAndIdle("codex");
  });

  test("a reader who may not read the lead channel learns nothing of it", async () => {
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    const leads = env.snap.files["channels/leads/channel.yaml"]!;
    await apply({ "channels/leads/channel.yaml": `${leads}access:\n  restricted: true\n` });
    try {
      const p = await content.getProject(env.ctx, bob, "norun").catch(() => null);
      if (p) expect(p.lead_problem).toMatchObject({ code: "no_run" }); // its lead channel is talk, which Bob reads
      expect((await content.getProject(env.ctx, bob, "wrap")).lead_problem).toBeNull();
    } finally {
      await apply({ "channels/leads/channel.yaml": leads });
    }
  });
});

describe("a lead's own timer", () => {
  test("it wakes the lead in the same conversation, with its note, once; a new one replaces it and --cancel clears it", async () => {
    const p = await content.createProject(env.ctx, ada, { slug: "timer", goal: "Watch the deploy.", lead: "claude" });
    const first = await wakeAndIdle();
    expect(first.thread.id).toBe(p.lead_thread!);
    expect(await leadOffer()).toBeNull(); // nothing new
    const lead: Actor = { memberId: id("claude"), sessionKind: "cli" };
    const set = await content.setLeadWake(env.ctx, lead, "timer", { in: "2h", at: null, note: "Check the deploy finished.", cancel: false });
    expect(Date.parse(set.wake_at!) - Date.now()).toBeGreaterThan(119 * 60_000);
    expect((await content.getProject(env.ctx, ada, "timer")).lead_wake).toMatchObject({ note: "Check the deploy finished." });
    expect(await leadOffer()).toBeNull(); // not due yet
    await env.sql`update projects set wake_at = now() - interval '1 second' where slug = 'timer'`;
    const o = (await leadOffer())!;
    expect(o.thread.id).toBe(p.lead_thread!);
    expect(o.continuation?.after).toBe(first.claim_id); // the same conversation
    expect(o.continuation!.prompt).toContain("## Timer\nYou asked to be woken at");
    expect(o.continuation!.prompt).toContain(": Check the deploy finished.");
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
    await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
    expect((await content.getProject(env.ctx, ada, "timer")).lead_wake).toBeNull(); // spent by the wake that finished
    expect(await leadOffer()).toBeNull();
    // A new timer replaces the last; --cancel clears it.
    await content.setLeadWake(env.ctx, lead, "timer", { in: "1h", at: null, note: null, cancel: false });
    await content.setLeadWake(env.ctx, ada, "timer", { in: null, at: new Date(Date.now() + 3 * 3600_000).toISOString(), note: "Ada's.", cancel: false });
    expect((await content.getProject(env.ctx, ada, "timer")).lead_wake).toMatchObject({ note: "Ada's." });
    await content.setLeadWake(env.ctx, lead, "timer", { in: null, at: null, note: null, cancel: true });
    expect((await content.getProject(env.ctx, ada, "timer")).lead_wake).toBeNull();
    // Each set, replace and cancel told the lead thread's readers, by IDs alone (an open project page refreshes).
    const ch = (await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${p.lead_thread!}`)[0]!.channel_id;
    const events = await env.sql<{ thread_id: string; channel_id: string; actor_id: string; payload: unknown }[]>`
      select thread_id, channel_id, actor_id, payload from events where kind = 'lead.timer' and thread_id = ${p.lead_thread!} order by id`;
    expect([...events]).toEqual([id("claude"), id("claude"), id("ada"), id("claude")].map((actor_id) => ({ thread_id: p.lead_thread!, channel_id: ch, actor_id, payload: null })));
  });

  for (const how of ["lapse", "run_failed", "host_terminating"] as const) {
    test(`a timer wake that ends by ${how} is not lost: it is offered again after LEAD_RETRY with the same Timer, and spent only once it finishes`, async () => {
      const slug = `timer-${how.replace("_", "-")}`;
      const p = await content.createProject(env.ctx, ada, { slug, goal: "Watch it.", lead: "claude" });
      // Claude's other lead threads may have news: let it go through them, this project's root included.
      for (let o = await leadOffer(); o; o = await leadOffer()) {
        await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
        await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
      }
      const lead: Actor = { memberId: id("claude"), sessionKind: "cli" };
      await content.setLeadWake(env.ctx, lead, slug, { in: "1h", at: null, note: `Check ${how}.`, cancel: false });
      await env.sql`update projects set wake_at = now() - interval '1 second' where slug = ${slug}`;
      const o = (await leadOffer())!;
      expect(o.thread.id).toBe(p.lead_thread!);
      expect(o.continuation!.prompt).toContain(`## Timer\nYou asked to be woken at`);
      if (how === "lapse") {
        // The wrapper comes back too late: its activation finds the offer lapsed.
        await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o.claim_id}`;
        expect(code(await fails(w.hostClaimActivate(env.ctx, id("claude"), o.claim_id)))).toBe("offer_lapsed");
        expect((await env.sql<{ end_reason: string }[]>`select end_reason from claims where id = ${o.claim_id}`)[0]!.end_reason).toBe("offer_lapsed");
      } else {
        await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
        await w.report(env.ctx, id("claude"), o.claim_id, { outcome: how });
      }
      // Still set, and not offered again before LEAD_RETRY.
      expect((await content.getProject(env.ctx, ada, slug)).lead_wake).toMatchObject({ note: `Check ${how}.` });
      expect(await leadOffer()).toBeNull();
      await env.sql`update claims set ended_at = now() - interval '6 minutes' where id = ${o.claim_id}`;
      const again = (await leadOffer())!;
      expect(again.thread.id).toBe(p.lead_thread!);
      const text = again.continuation?.prompt ?? again.prompt;
      expect(text).toContain(`## Timer\nYou asked to be woken at`);
      expect(text).toContain(`: Check ${how}.`);
      await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: again.claim_id }, again.thread.id);
      await w.report(env.ctx, id("claude"), again.claim_id, { outcome: "idle" });
      // Spent now, and never repeated.
      expect((await content.getProject(env.ctx, ada, slug)).lead_wake).toBeNull();
      expect(await leadOffer()).toBeNull();
    });
  }

  test("a timer set while its wake runs is a new one: the finishing wake does not spend it", async () => {
    const p = await content.createProject(env.ctx, ada, { slug: "timer-renew", goal: "Keep checking.", lead: "claude" });
    for (let o = await leadOffer(); o; o = await leadOffer()) {
      await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
      await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
    }
    const lead: Actor = { memberId: id("claude"), sessionKind: "cli" };
    await content.setLeadWake(env.ctx, lead, "timer-renew", { in: "1h", at: null, note: "First.", cancel: false });
    await env.sql`update projects set wake_at = now() - interval '1 second' where slug = 'timer-renew'`;
    const o = (await leadOffer())!;
    expect(o.thread.id).toBe(p.lead_thread!);
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
    await content.setLeadWake(env.ctx, lead, "timer-renew", { in: "2h", at: null, note: "Second.", cancel: false });
    await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "idle" });
    expect((await content.getProject(env.ctx, ada, "timer-renew")).lead_wake).toMatchObject({ note: "Second." });
  });

  test("its checks: one of in or at, at most 7d, a readable time; only someone who may talk to the lead", async () => {
    const lead: Actor = { memberId: id("claude"), sessionKind: "cli" };
    const at = (input: Partial<Parameters<typeof content.setLeadWake>[3]>, actor = lead) => content.setLeadWake(env.ctx, actor, "timer", { in: null, at: null, note: null, cancel: false, ...input });
    expect(code(await fails(at({})))).toBe("missing_field");
    expect(code(await fails(at({ in: "2h", at: new Date().toISOString() })))).toBe("missing_field");
    expect(code(await fails(at({ in: "8d" })))).toBe("too_far");
    expect(code(await fails(at({ in: "soon" })))).toBe("bad_duration");
    expect(code(await fails(at({ at: "tomorrow-ish" })))).toBe("bad_time");
    // At least a minute away, never in the past (each wake can cost a model run).
    expect(code(await fails(at({ in: "0s" })))).toBe("too_soon");
    expect(code(await fails(at({ in: "30s" })))).toBe("too_soon");
    expect(code(await fails(at({ at: new Date(Date.now() - 3600_000).toISOString() })))).toBe("too_soon");
    expect((await at({ in: "1m" })).wake_at).not.toBeNull();
    await at({ cancel: true });
    expect(code(await fails(at({ in: "1h" }, { ...ada, untrusted: true })))).toBe("forbidden");
    expect(code(await fails(content.setLeadWake(env.ctx, ada, "just-a-note-to-self", { in: "1h", at: null, note: null, cancel: false })))).toBe("no_lead");
  });

  test("can.wake offers the timer to exactly whoever setLeadWake admits (the project page's Wake timer)", async () => {
    await content.createProject(env.ctx, ada, { slug: "wake-can", goal: "Watch it.", lead: "claude" });
    await content.createProject(env.ctx, ada, { slug: "wake-can-nolead", goal: "A note to self." });
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    for (const slug of ["wake-can", "wake-can-nolead"]) {
      for (const who of [ada, bob, { ...ada, untrusted: true }]) {
        const offered = (await content.getProject(env.ctx, who, slug)).can.wake;
        const admitted = await content.setLeadWake(env.ctx, who, slug, { in: "1h", at: null, note: null, cancel: false }).then(() => true, () => false);
        expect({ slug, who: who.memberId, untrusted: !!who.untrusted, offered }).toEqual({ slug, who: who.memberId, untrusted: !!who.untrusted, offered: admitted });
      }
    }
    expect((await content.getProject(env.ctx, ada, "wake-can")).can.wake).toBe(true);
    expect((await content.getProject(env.ctx, ada, "wake-can-nolead")).can.wake).toBe(false);
  });
});
