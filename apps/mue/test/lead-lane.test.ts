// The lead lane (ADR 0009): a project's agent lead wakes as a
// `lead` claim on its lead thread when something new it may read is posted there. A lead holds no claim token: it acts
// with its agent's own session. A wake takes no capacity, channel slot or checkout, leaves the thread in state `lead`, parks
// when its run goes idle and continues the same conversation next time; `too_long` starts the next wake fresh from
// `lead.md`. A person who leads follows the lead thread, and nothing runs for them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { agentSession, authenticate, createSession } from "../src/server/auth.ts";
import { tx } from "../src/server/db.ts";
import { buildApp } from "../src/server/http.ts";
import { leadsCappedBy } from "../src/server/leadlane.ts";
import * as files from "../src/server/files.ts";
import { setRole } from "../src/server/people.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { kill, why } from "../src/server/ops.ts";
import { listRuns } from "../src/server/transcripts.ts";
import { threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project. Unblock what is stuck.\n";
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const leadOffer = (agent = "claude") => w.offer(env.ctx, id(agent), null, false, "lead");
const claimOf = async (cid: string) => (await env.sql<{ kind: string; status: string; end_reason: string | null; slot: number | null }[]>`select kind, status, end_reason, slot from claims where id = ${cid}`)[0]!;
const stateOf = async (th: string) => (await w.getThread(env.sql, th)).state;

/**
 * How a lead's wake loses its project: through the content sync (a lead change or retirement committed to
 * project.yaml), or with the projection alone changed under it (the heartbeat's own recheck, whatever the sync did).
 */
const REVOKED: { slug: string; stale: boolean; how: string; revoke: (slug: string) => Promise<unknown> }[] = [
  { slug: "rv-lead", stale: false, how: "the project gets another lead", revoke: (slug) => content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: `title: P\ngoal: G.\nlead: codex\n`, base_rev: "HEAD" }) },
  { slug: "rv-lead-stale", stale: true, how: "the project gets another lead", revoke: (slug) => content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: `title: P\ngoal: G.\nlead: bob\n`, base_rev: "HEAD" }) },
  { slug: "rv-retire", stale: false, how: "the project is retired", revoke: (slug) => content.deleteDoc(env.ctx, ada, `projects/${slug}/project.yaml`) },
  { slug: "rv-retire-stale", stale: true, how: "the project is retired", revoke: (slug) => content.deleteDoc(env.ctx, ada, `projects/${slug}/project.yaml`) },
  { slug: "rv-db", stale: false, how: "only the projection names another lead", revoke: (slug) => env.sql`update projects set lead_id = ${id("bob")} where slug = ${slug}` },
  { slug: "rv-db-stale", stale: true, how: "only the projection retires the project", revoke: (slug) => env.sql`update projects set retired = true where slug = ${slug}` },
];

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "lead lane test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}

async function project(slug: string, lead = "claude"): Promise<string> {
  const p = await content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead });
  return p.lead_thread!;
}

/** What the wrapper does with an offer: activate it, as `mue claim` with its token does. */
async function wake(agent = "claude"): Promise<{ offer: w.Offer; actor: Actor }> {
  const offer = await leadOffer(agent);
  if (!offer) throw new Error("no lead offer");
  const actor: Actor = { memberId: id(agent), sessionKind: "claim", claimId: offer.claim_id };
  await w.claim(env.ctx, actor, offer.thread.id);
  return { offer, actor };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    // The leads channel's run gives the lead its provider and workspace (and a default model and effort).
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\nops:\n  max_concurrent: 1\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
    // Only Ada may edit one project's files and read another's notes; the lead's own rights decide (I12).
    "taxonomy/tags.yaml": `${snap0.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/locked/": { grants: { edit: [member:ada] } }\n`
      + `  "workspace:projects/private/lead.md": { grants: { read: [member:ada] } }\n  "workspace:projects/secret/": { grants: { read: [member:ada] } }\n`,
    // An ordinary person, an admin agent, and two agents of their own for the provider-hold and candidate tests.
    // Lena works dev/implement too, so a work offer can be her provider's probe.
    "channels/dev/implement/channel.yaml": snap0.files["channels/dev/implement/channel.yaml"]!.replace("work: [member:claude]", "work: [member:claude, member:lena]"),
    "people/members/bob.yaml": "id: mb_ldbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/boss.yaml": "id: mb_ldboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "people/members/lena.yaml": "id: mb_ldlena\nname: Lena\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "people/members/milo.yaml": "id: mb_ldmilo\nname: Milo\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "people/members/pia.yaml": "id: mb_ldpia\nname: Pia\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
  });
  env.snap = await active(env.ctx);
  // Capacity 1: a lead's wake must never take it.
  for (const m of ["claude", "codex", "boss", "lena", "milo", "pia"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterAll(() => env.close());

describe("the lead lane", () => {
  test("a new project wakes its lead in the leads channel's workspace, outside capacity, slots and the thread's state", async () => {
    const lt = await project("alpha");
    expect(await leadOffer("codex")).toBeNull(); // only the project's lead is woken
    const { offer, actor } = await wake();
    expect(offer).toMatchObject({
      thread: { id: lt, channel_path: "leads" }, lead: { project: "alpha" }, secrets: [],
      run: { workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", worktree: false },
    });
    expect(offer.continuation).toBeUndefined();
    expect(offer.prompt).toContain("You lead this project. Unblock what is stuck.");
    expect(offer.prompt).toContain("Make alpha better.");
    expect(offer.prompt).toContain("## Your notes\n(none here)");
    expect(offer.prompt).toContain(`mue exit too_long --thread ${lt}`);
    expect(await claimOf(offer.claim_id)).toMatchObject({ kind: "lead", status: "active", slot: null });
    expect(await stateOf(lt)).toBe("lead");
    // One wake at a time per lead thread.
    await w.reply(env.ctx, ada, lt, "Start with the login page.");
    expect(await leadOffer()).toBeNull();
    // The capacity of 1 is still free for work, and the leads channel's single slot was not taken.
    const work = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Some work", body: "Do it." });
    const o = await w.offer(env.ctx, id("claude"), work.id);
    expect(o?.thread.id).toBe(work.id);
    await w.report(env.ctx, id("claude"), o!.claim_id, { outcome: "host_terminating" });
    // The lead's reply is its own; `mue exits` shows its one exit.
    await w.reply(env.ctx, actor, lt, "On it.");
    const d = await threadDetail(env.ctx, ada, lt);
    expect(d.exits).toEqual([]);
    expect(d.exits_help).toContain(`mue exit too_long --thread ${lt}`);
    // A lead may be unable to edit its notes (sensitive, confined, path rules, capped): the help says so conditionally.
    expect(d.exits_help).toContain("first replace projects/alpha/lead.md with your notes, if you may edit it; the next wake starts a fresh conversation from your template, the goal and those notes");
  });

  test("every wake is handed the Mue-wide lead guide: the configuration's, else the built-in seed copy", async () => {
    const builtin = readFileSync(new URL("../seed/skills/mue/LEAD.md", import.meta.url), "utf8");
    const saved = (await active(env.ctx)).files["skills/mue/LEAD.md"] ?? null;
    try {
      // A configuration without one: the built-in, beside the configuration's own skill files.
      await apply({ "skills/mue/LEAD.md": null });
      const lt = await project("guide-builtin");
      const { offer } = await wake();
      expect(offer.thread.id).toBe(lt);
      expect(offer.skill["skills/mue/LEAD.md"]).toBe(builtin);
      expect(offer.skill["skills/mue/SKILL.md"]).toBeDefined();
      expect(offer.prompt).toContain("`skills/mue/LEAD.md`");
      // The guide teaches what the prompt no longer carries, and that `too_long` is a last resort.
      expect(builtin).toContain("`too_long` is a last resort");
      expect(builtin).toContain("mue lead-wake <slug>");
      // The configuration's own replaces it, and is in the wake's fingerprint.
      await apply({ "skills/mue/LEAD.md": "# Our lead guide\n" });
      const lt2 = await project("guide-config");
      const own = await wake();
      expect(own.offer.thread.id).toBe(lt2);
      expect(own.offer.skill["skills/mue/LEAD.md"]).toBe("# Our lead guide\n");
    } finally {
      await apply({ "skills/mue/LEAD.md": saved });
    }
  });

  test("idle ends the wake; the next one continues the conversation with only what it has not seen", async () => {
    const lt = await project("beta");
    const first = await wake();
    // A message handed to the wake as a follow-up is seen; the lead's own posts never wake it.
    const m = await w.reply(env.ctx, ada, lt, "Seen during the wake.");
    const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: first.offer.claim_id }]);
    expect(hb.claims[0]!.follow_ups.map((f) => f.body)).toEqual(["Seen during the wake."]);
    await w.heartbeat(env.ctx, id("claude"), [{ claim_id: first.offer.claim_id, ack_message_id: m.id }]);
    await w.reply(env.ctx, first.actor, lt, "Noted.");
    await w.report(env.ctx, id("claude"), first.offer.claim_id, { outcome: "idle" });
    expect(await claimOf(first.offer.claim_id)).toMatchObject({ status: "ended", end_reason: "lead_idle" });
    expect(await stateOf(lt)).toBe("lead");
    const after = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: first.offer.claim_id }], [first.offer.claim_id]);
    expect(after.claims[0]).toMatchObject({ claim_status: "ended", end_reason: "lead_idle", cancel: false });
    expect(after.release).toEqual([]); // its conversation stays parked for the next wake
    expect(await leadOffer()).toBeNull();
    await w.reply(env.ctx, env.actor("claude"), lt, "The lead's own note, from elsewhere.");
    expect(await leadOffer()).toBeNull();

    await content.leadMessage(env.ctx, ada, "beta", "Now look at billing.");
    const next = await wake();
    expect(next.offer.continuation?.after).toBe(first.offer.claim_id);
    expect(next.offer.continuation?.prompt).toContain("Now look at billing.");
    expect(next.offer.continuation?.prompt).not.toContain("Seen during the wake.");
    expect(next.offer.continuation?.prompt).not.toContain("Make beta better.");
    expect(next.offer.step).toBe(first.offer.step);
    expect(next.offer.prompt).toContain("Now look at billing."); // the full prompt, for a fresh conversation
  });

  test("too_long ends the wake; the next one starts fresh from lead.md, which the lead may write", async () => {
    const lt = await project("notes");
    const { offer } = await wake();
    // The lead's own session, with no claim, ends its live wake.
    const actor: Actor = { memberId: id("claude"), sessionKind: "cli" };
    await content.writeDoc(env.ctx, actor, { path: "projects/notes/lead.md", text: "# Notes\nLogin page is done; billing next.\n" });
    // The exit is the lead's own: a person, or a wrong exit name, is refused.
    expect(code(await fails(w.exitThread(env.ctx, ada, lt, { exit: "too_long" })))).toBe("lead_thread");
    const unknown = await fails(w.exitThread(env.ctx, actor, lt, { exit: "done" }));
    expect(code(unknown)).toBe("unknown_exit");
    expect(unknown.extra["exits"]).toContain("first replace projects/notes/lead.md with your notes, if you may edit it;");
    expect(await w.exitThread(env.ctx, actor, lt, { exit: "too_long" })).toEqual({ state: "lead", successors: [] });
    // With no wake running there is nothing to end.
    expect(code(await fails(w.exitThread(env.ctx, actor, lt, { exit: "too_long" })))).toBe("lead_thread");
    expect(await claimOf(offer.claim_id)).toMatchObject({ status: "ended", end_reason: "lead_fresh" });
    expect(await stateOf(lt)).toBe("lead");
    expect(await leadOffer()).toBeNull(); // nothing new yet

    await content.leadMessage(env.ctx, ada, "notes", "Carry on.");
    const fresh = await wake();
    expect(fresh.offer.continuation).toBeUndefined();
    expect(fresh.offer.prompt).toContain("Login page is done; billing next.");
    expect(fresh.offer.prompt).toContain("Carry on.");
  });

  test("an unfinished wake is offered again after a pause; a lapsed offer leaves the thread a lead thread", async () => {
    const lt = await project("gamma");
    const { offer } = await wake();
    // A lease that lapses goes stale; the next heartbeat revives the wake (it holds no slot or thread).
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${offer.claim_id}`;
    await w.sweep(env.ctx);
    expect(await claimOf(offer.claim_id)).toMatchObject({ status: "stale" });
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "active" });
    await w.report(env.ctx, id("claude"), offer.claim_id, { outcome: "run_failed", error: "boom" });
    expect(await claimOf(offer.claim_id)).toMatchObject({ end_reason: "run_failed" });
    expect(await leadOffer()).toBeNull();
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where id = ${offer.claim_id}`;
    const again = await leadOffer();
    expect(again?.thread.id).toBe(lt);
    expect(again?.continuation).toBeUndefined(); // it never finished, so there is nothing to continue
    // Not activated in time: the sweeper ends it, and the thread is untouched.
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${again!.claim_id}`;
    await w.sweep(env.ctx);
    expect(await claimOf(again!.claim_id)).toMatchObject({ status: "ended", end_reason: "offer_lapsed" });
    expect(await stateOf(lt)).toBe("lead");
  });

  test("a lead acts with its agent's own session, and the prompt says when it cannot read or edit its notes", async () => {
    // projects/locked/ is edit: [ada]; projects/private/lead.md is read: [ada].
    for (const slug of ["locked", "private"]) {
      const lt = await project(slug);
      await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/lead.md`, text: `# ${slug} notes by Ada\n` });
      const offer = (await leadOffer())!;
      expect(offer.thread.id).toBe(lt);
      // No claim token: the wrapper activates the wake, and the lead runs with the session its wrapper holds.
      expect(offer.claim_token).toBeNull();
      expect(offer.prompt).toContain("there is no claim to take");
      await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: offer.claim_id }, lt);
      const { actor } = await authenticate(env.ctx, await agentSession(env.ctx, id("claude")));
      expect(actor).toEqual({ memberId: id("claude"), sessionKind: "cli", leadSession: true });
      const own: Actor = { memberId: id("claude"), sessionKind: "cli" };
      const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e) => code(e));
      for (const a of [actor, own]) expect(await outcome(content.readDoc(env.ctx, a, `projects/${slug}/lead.md`))).toBe(slug === "private" ? "not_found" : "ok");
      for (const a of [actor, own]) {
        const listed = (await content.listDocs(env.ctx, a, { prefix: `projects/${slug}/` })).map((d) => d.path);
        expect(listed.includes(`projects/${slug}/lead.md`)).toBe(slug !== "private");
      }
      const write = (a: Actor) => outcome(content.writeDoc(env.ctx, a, { path: `projects/${slug}/lead.md`, text: "# Mine\n", base_rev: "HEAD" }));
      expect(await write(actor)).toBe(await write(own));
      if (slug === "locked") {
        expect(await write(actor)).toBe("forbidden");
        expect(offer.prompt).toContain("You may not edit `projects/locked/lead.md` under this workspace's path rules");
        expect(offer.prompt).toContain("# locked notes by Ada");
      } else {
        expect(offer.prompt).toContain("`projects/private/lead.md`: you may not read it under this workspace's path rules");
        expect(offer.prompt).not.toContain("notes by Ada");
      }
      await w.report(env.ctx, id("claude"), offer.claim_id, { outcome: "idle" });
    }
  });

  test("a path rule that stops the agent reading its project ends the wake, and no new one is offered", async () => {
    const lt = await project("secret");
    expect(await leadOffer()).toBeNull(); // projects/secret/ is read: [ada]
    const tags = (await active(env.ctx)).files["taxonomy/tags.yaml"]!;
    await apply({ "taxonomy/tags.yaml": tags.replace(`"workspace:projects/secret/": { grants: { read: [member:ada] } }`, `"workspace:projects/secret/": { grants: { read: [member:ada, member:claude] } }`) });
    const { offer } = await wake();
    expect(offer.thread.id).toBe(lt);
    await apply({ "taxonomy/tags.yaml": tags });
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true });
    await w.reply(env.ctx, ada, lt, "Anyone?");
    expect(await leadOffer()).toBeNull();
  });

  for (const r of REVOKED) {
    test(`a ${r.stale ? "stale" : "live"} wake ends, is cancelled and discloses nothing once ${r.how} (${r.slug})`, async () => {
      const lt = await project(r.slug);
      const { offer } = await wake();
      expect(offer.thread.id).toBe(lt);
      if (r.stale) {
        await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${offer.claim_id}`;
        await w.sweep(env.ctx);
        expect(await claimOf(offer.claim_id)).toMatchObject({ status: "stale" });
      }
      await r.revoke(r.slug);
      // The content sync ends it on its own, before any heartbeat; with only the projection changed, the heartbeat does.
      expect((await claimOf(offer.claim_id)).status).toBe(r.slug.startsWith("rv-db") ? (r.stale ? "stale" : "active") : "ended");
      // Posted after the change: a follow-up the old lead must never be handed.
      await w.reply(env.ctx, ada, lt, `Private plans for ${r.slug}.`);
      for (let beat = 0; beat < 2; beat++) {
        const hb = (await w.heartbeat(env.ctx, id("claude"), [{ claim_id: offer.claim_id }])).claims[0]!;
        expect(hb).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true, follow_ups: [] });
      }
      expect(await claimOf(offer.claim_id)).toMatchObject({ status: "ended", end_reason: "lead_revoked" });
      if (r.slug === "rv-lead") {
        // The new lead is offered its first wake now, not after the old one's retry pause; its run never continues the old one.
        const o = (await leadOffer("codex"))!;
        expect(o.thread.id).toBe(lt);
        expect(o.continuation).toBeUndefined();
        expect(o.prompt).toContain(`Private plans for ${r.slug}.`);
        // Done with it: idle, so nothing here is left for codex's later wakes.
        await w.claim(env.ctx, { memberId: id("codex"), sessionKind: "claim", claimId: o.claim_id }, lt);
        await w.report(env.ctx, id("codex"), o.claim_id, { outcome: "idle" });
      }
    });
  }

  test("an admin agent leads only by an owner's or admin's choice, and wakes in any leads channel", async () => {
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    // An ordinary member neither names an admin agent as a project's lead, nor changes a lead to one (I2).
    expect(code(await fails(content.createProject(env.ctx, bob, { slug: "privm", title: "Priv", goal: "Steer it.", lead: "boss", owner: "bob" })))).toBe("plan_invalid");
    await project("privc", "bob");
    expect(code(await fails(content.writeDoc(env.ctx, bob, { path: "projects/privc/project.yaml", text: "title: Project privc\ngoal: Steer it.\nlead: boss\n", base_rev: "HEAD" })))).toBe("plan_invalid");
    // An owner may, while the leads channel is unrestricted too (lead_unrestricted is gone): it wakes there, and its
    // session acts there as a member (ADR 0013, lead-session-cap.test.ts).
    const lt = await project("priv", "boss");
    const o = (await leadOffer("boss"))!;
    expect(o.thread.id).toBe(lt);
    // Its wake was built for an unrestricted channel: made restricted before activation, the offer no longer activates.
    const leads = (await active(env.ctx)).files["channels/leads/channel.yaml"]!;
    await apply({ "channels/leads/channel.yaml": `${leads}access:\n  restricted: true\n` });
    const actor: Actor = { memberId: id("boss"), sessionKind: "claim", claimId: o.claim_id };
    expect(code(await fails(w.claim(env.ctx, actor, lt)))).toBe("offer_lapsed");
    expect(await claimOf(o.claim_id)).toMatchObject({ status: "ended", end_reason: "lead_revoked" });
    await apply({ "channels/leads/channel.yaml": leads });
  });

  test("an admin agent's live wake ends when the channel becomes unrestricted", async () => {
    const leads = (await active(env.ctx)).files["channels/leads/channel.yaml"]!;
    await apply({ "channels/leads/channel.yaml": `${leads}access:\n  restricted: true\n` });
    await content.leadMessage(env.ctx, ada, "priv", "Wake up.");
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where thread_id = (select id from threads where lead_of = 'priv')`;
    const { offer } = await wake("boss");
    await apply({ "channels/leads/channel.yaml": leads });
    expect((await w.heartbeat(env.ctx, id("boss"), [{ claim_id: offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true, follow_ups: [] });
  });

  test("promoting a member-agent lead to admin in an unrestricted channel ends its wake; the next one wakes as before", async () => {
    const lt = await project("promo", "pia");
    const { offer } = await wake("pia");
    const pia = (await active(env.ctx)).files["people/members/pia.yaml"]!;
    await apply({ "people/members/pia.yaml": pia.replace("role: member", "role: admin") });
    try {
      // The wake was built for a member agent (its trust record): it ends.
      expect((await w.heartbeat(env.ctx, id("pia"), [{ claim_id: offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true });
      // The next wake is offered, as an admin agent's in an unrestricted channel: its session acts there as a member.
      const next = (await leadOffer("pia"))!;
      expect(next.thread.id).toBe(lt);
      await w.claim(env.ctx, { memberId: id("pia"), sessionKind: "claim", claimId: next.claim_id }, lt);
      await w.report(env.ctx, id("pia"), next.claim_id, { outcome: "idle" });
    } finally {
      await apply({ "people/members/pia.yaml": pia });
    }
  });

  test("suspending the agent ends its wake, and the thread stays a lead thread", async () => {
    const lt = await project("susp", "lena");
    const { offer } = await wake("lena");
    const { suspend } = await import("../src/server/people.ts");
    await suspend(env.ctx, ada, "lena", true);
    try {
      expect(await claimOf(offer.claim_id)).toMatchObject({ status: "ended", end_reason: "suspended" });
      expect(await stateOf(lt)).toBe("lead");
      const states = await env.sql`select 1 from events where thread_id = ${lt} and kind = 'thread.state'`;
      expect(states.length).toBe(0);
      expect(await leadOffer("lena")).toBeNull();
    } finally {
      await suspend(env.ctx, ada, "lena", false);
    }
  });

  test("a draining host gets no new lead offer, and a live wake on it continues", async () => {
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where member_id = ${id("pia")}`;
    await project("drain", "pia");
    const first = await wake("pia");
    await project("drain2", "pia");
    await env.sql`update hosts set draining_at = now() where member_id = ${id("pia")}`;
    try {
      expect(await leadOffer("pia")).toBeNull();
      expect((await w.heartbeat(env.ctx, id("pia"), [{ claim_id: first.offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "active", cancel: false });
    } finally {
      await env.sql`update hosts set draining_at = null where member_id = ${id("pia")}`;
    }
  });

  test("after a usage-limit hold, a lead's wake is its provider's one probe, and finishing it lifts the hold", async () => {
    const hold = () => env.sql`insert into provider_holds (host_id, provider, until) values (${id("lena")}, 'claudeAgent', now() - interval '1 second')
                               on conflict (host_id, provider) do update set until = excluded.until`;
    const holds = async () => (await env.sql`select 1 from provider_holds where host_id = ${id("lena")}`).length;
    await project("probe-a", "lena");
    await project("probe-b", "lena");
    await hold();
    // One probe: the second lead thread waits, and so does work on the same provider.
    const { offer } = await wake("lena");
    expect(await leadOffer("lena")).toBeNull();
    const work = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Probe work", body: "Do it." });
    expect(await w.offer(env.ctx, id("lena"), work.id)).toBeNull();
    // The wake went idle: a run got through, so the host is out of probing.
    await w.report(env.ctx, id("lena"), offer.claim_id, { outcome: "idle" });
    expect(await holds()).toBe(0);
    // And the reverse: a live work probe keeps the next lead's wake waiting.
    await hold();
    const o = (await w.offer(env.ctx, id("lena"), work.id))!;
    expect(o.thread.id).toBe(work.id);
    expect(await leadOffer("lena")).toBeNull();
    await w.report(env.ctx, id("lena"), o.claim_id, { outcome: "host_terminating" });
    await env.sql`delete from provider_holds where host_id = ${id("lena")}`;
  });

  test("lead threads whose run the agent cannot take never starve one it can", async () => {
    for (let i = 0; i < 5; i++) {
      await content.writeDoc(env.ctx, ada, { path: `projects/nomodel-${i}/project.yaml`, text: `title: No model ${i}\ngoal: Wait.\nlead: milo\nlead_model: unavailable-model\n` });
    }
    const lt = await project("supported", "milo");
    expect((await leadOffer("milo"))?.thread.id).toBe(lt);
  });

  test("a retired project wakes nobody, and a live offer on it no longer activates", async () => {
    const lt = await project("retired", "milo");
    const o = (await leadOffer("milo"))!;
    expect(o.thread.id).toBe(lt);
    await content.deleteDoc(env.ctx, ada, "projects/retired/project.yaml");
    // Retiring it ended the offer at once.
    expect(await claimOf(o.claim_id)).toMatchObject({ status: "ended", end_reason: "lead_revoked" });
    const actor: Actor = { memberId: id("milo"), sessionKind: "claim", claimId: o.claim_id };
    expect(code(await fails(w.claim(env.ctx, actor, lt)))).toBe("claim_superseded");
    // Unread messages and the retry pause over: still nothing.
    await w.reply(env.ctx, ada, lt, "Anyone there?");
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where id = ${o.claim_id}`;
    expect(await leadOffer("milo")).toBeNull();
  });

  test("a parked lead conversation is released when the project gets another lead; a kill switch stops wakes", async () => {
    const lt = await project("delta");
    const { offer } = await wake();
    await w.report(env.ctx, id("claude"), offer.claim_id, { outcome: "idle" });
    await content.writeDoc(env.ctx, ada, { path: "projects/delta/project.yaml", text: "title: Project delta\ngoal: Make delta better.\nlead: codex\n", base_rev: "HEAD" });
    expect((await w.heartbeat(env.ctx, id("claude"), [], [offer.claim_id])).release).toEqual([offer.claim_id]);
    // The new lead wakes on the whole thread, with no conversation to continue.
    const k = await kill(env.ctx, ada, { scope: "channel_tree", target: "leads", reason: "test", mode: "stop" });
    expect(await leadOffer("codex")).toBeNull();
    await env.sql`update kill_switches set lifted_at = now() where id = ${k.id}`;
    const o = (await leadOffer("codex"))!;
    expect(o.thread.id).toBe(lt);
    expect(o.continuation).toBeUndefined();
  });

  test("a person who leads follows the lead thread, and nothing runs for them", async () => {
    const lt = await project("human", "ada");
    const [f] = await env.sql`select 1 from follows where member_id = ${ada.memberId} and thread_id = ${lt}`;
    expect(f).toBeTruthy();
    await w.reply(env.ctx, env.actor("codex"), lt, "A question for the lead.");
    expect(await leadOffer("claude")).toBeNull();
    expect(await leadOffer("codex")).toBeNull();
  });

  test("a lead thread's runs, and its claims' events, follow its channel (I1)", async () => {
    const lt = await project("runs");
    const { offer } = await wake();
    expect(offer.thread.id).toBe(lt);
    await w.report(env.ctx, id("claude"), offer.claim_id, { outcome: "idle" });
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    const runs = async (a: Actor, q = {}) => (await listRuns(env.ctx, a, q)).filter((r) => r.thread === lt).map((r) => r.claim);
    expect(await runs(bob)).toEqual([offer.claim_id]);
    expect(await runs(bob, { channel: "leads" })).toEqual([offer.claim_id]);
    const events = await env.sql<{ channel_id: string }[]>`select distinct channel_id from events where claim_id = ${offer.claim_id}`;
    expect(events.map((e) => e.channel_id)).toEqual(["ch_leads"]);
    const leads = (await active(env.ctx)).files["channels/leads/channel.yaml"]!;
    await apply({ "channels/leads/channel.yaml": `${leads}access:\n  restricted: true\n` });
    try {
      // Restricted, the leads channel is hidden from Bob, and so are its lead threads' runs, whatever project he reads.
      expect(await runs(bob)).toEqual([]);
      expect(code(await fails(listRuns(env.ctx, bob, { channel: "leads" })))).toBe("not_found");
      expect(await runs(ada)).toEqual([offer.claim_id]);
    } finally {
      await apply({ "channels/leads/channel.yaml": leads });
    }
  });

  test("mue why does not count a lead's wake against its agent's capacity (I6)", async () => {
    await project("why", "pia");
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where member_id = ${id("pia")} and status = 'ended'`;
    const { offer } = await wake("pia");
    const staged = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Why work", body: "" });
    await w.runThread(env.ctx, ada, staged.id, { for: "pia", mode: "next" });
    const r = JSON.stringify(await why(env.ctx, ada, staged.id));
    expect(r).toContain("blockers");
    expect(r).not.toContain("at capacity");
    await w.report(env.ctx, id("pia"), offer.claim_id, { outcome: "idle" });
    await w.unstageRun(env.ctx, ada, staged.id);
  });
});

// Lead communication: a wake that did not finish gives nothing away and comes back, with a pause
// that grows; the project page says how the last wake went; making a lead's agent an admin in an unrestricted channel
// says what it costs; and a person's files reach the lead.
describe("lead communication", () => {
  const rex = () => id("rex");
  const rexOffer = () => leadOffer("rex");
  /** Move this thread's last wake's end back, as that much time passing would. */
  const endedAgo = (cid: string, minutes: number) => env.sql`update claims set ended_at = now() - make_interval(mins => ${minutes}) where id = ${cid}`;
  const prompts = (o: w.Offer) => `${o.prompt}\n${o.continuation?.prompt ?? ""}`;
  let lt = "";

  beforeAll(async () => {
    await apply({ "people/members/rex.yaml": "id: mb_ldrex\nname: Rex\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n" });
    env.snap = await active(env.ctx);
    await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${rex()}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}, now())`;
    lt = await project("comms", "rex");
    // Its first wake (the new project) finishes.
    const first = (await rexOffer())!;
    expect(first.thread.id).toBe(lt);
    expect((await content.getProject(env.ctx, ada, "comms")).lead_state).toMatchObject({ state: "waking" });
    await w.hostClaimActivate(env.ctx, rex(), first.claim_id);
    expect((await content.getProject(env.ctx, ada, "comms")).lead_state).toMatchObject({ state: "awake" });
    await w.report(env.ctx, rex(), first.claim_id, { outcome: "idle" });
    expect((await content.getProject(env.ctx, ada, "comms")).lead_state).toMatchObject({ state: "idle", reason: null, retry_at: null });
  });

  test("a launch that fails hands the wake back: the same unseen message is offered again after the pause", async () => {
    await content.leadMessage(env.ctx, ada, "comms", "Message one.");
    const o = (await rexOffer())!;
    expect(prompts(o)).toContain("Message one.");
    // The wrapper reports the failure before (or without) activating it, as a crashed launch does now.
    await w.report(env.ctx, rex(), o.claim_id, { outcome: "run_failed", error: "boom" });
    const failed = (await content.getProject(env.ctx, ada, "comms")).lead_state!;
    expect(failed).toMatchObject({ state: "failed", reason: "run_failed" });
    expect(failed.retry_at!.getTime() - failed.at.getTime()).toBe(5 * 60_000);
    expect(await rexOffer()).toBeNull();
    await endedAgo(o.claim_id, 6);
    const again = (await rexOffer())!;
    expect(again.thread.id).toBe(lt);
    expect(prompts(again)).toContain("Message one.");
    await w.hostClaimActivate(env.ctx, rex(), again.claim_id);
    await w.report(env.ctx, rex(), again.claim_id, { outcome: "idle" });
  });

  test("an offer that lapses before its session starts is offered again, with what it was given", async () => {
    await content.leadMessage(env.ctx, ada, "comms", "Message two.");
    const o = (await rexOffer())!;
    expect(prompts(o)).toContain("Message two.");
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o.claim_id}`;
    await w.sweep(env.ctx);
    expect(await claimOf(o.claim_id)).toMatchObject({ status: "ended", end_reason: "offer_lapsed" });
    expect((await content.getProject(env.ctx, ada, "comms")).lead_state).toMatchObject({ state: "failed", reason: "offer_lapsed" });
    await endedAgo(o.claim_id, 6);
    const again = (await rexOffer())!;
    expect(prompts(again)).toContain("Message two.");
    await w.hostClaimActivate(env.ctx, rex(), again.claim_id);
    await w.report(env.ctx, rex(), again.claim_id, { outcome: "idle" });
  });

  test("a wake that finishes sees its messages exactly once", async () => {
    await content.leadMessage(env.ctx, ada, "comms", "Message three.");
    const o = (await rexOffer())!;
    expect(prompts(o)).toContain("Message three.");
    await w.hostClaimActivate(env.ctx, rex(), o.claim_id);
    await w.report(env.ctx, rex(), o.claim_id, { outcome: "idle" });
    await endedAgo(o.claim_id, 120);
    expect(await rexOffer()).toBeNull();
    // The next message wakes it with that message alone as new.
    await content.leadMessage(env.ctx, ada, "comms", "Message four.");
    const next = (await rexOffer())!;
    expect(next.continuation!.prompt).toContain("Message four.");
    expect(next.continuation!.prompt).not.toContain("Message three.");
    await w.hostClaimActivate(env.ctx, rex(), next.claim_id);
    await w.report(env.ctx, rex(), next.claim_id, { outcome: "idle" });
  });

  test("a wake that keeps failing backs off: 5, 10, 20, then 30 minutes; one that finishes starts the count again", async () => {
    await content.leadMessage(env.ctx, ada, "comms", "Are you there?");
    for (const pause of [5, 10, 20, 30, 30]) {
      const o = (await rexOffer())!;
      expect(prompts(o)).toContain("Are you there?");
      await w.report(env.ctx, rex(), o.claim_id, { outcome: "run_failed", error: "still broken" });
      const s = (await content.getProject(env.ctx, ada, "comms")).lead_state!;
      expect((s.retry_at!.getTime() - s.at.getTime()) / 60_000).toBe(pause);
      await endedAgo(o.claim_id, pause - 1);
      expect(await rexOffer()).toBeNull();
      await endedAgo(o.claim_id, pause + 1);
    }
    const ok = (await rexOffer())!;
    await w.hostClaimActivate(env.ctx, rex(), ok.claim_id);
    await w.report(env.ctx, rex(), ok.claim_id, { outcome: "idle" });
    await content.leadMessage(env.ctx, ada, "comms", "Once more.");
    const o = (await rexOffer())!;
    await w.report(env.ctx, rex(), o.claim_id, { outcome: "run_failed", error: "again" });
    const s = (await content.getProject(env.ctx, ada, "comms")).lead_state!;
    expect((s.retry_at!.getTime() - s.at.getTime()) / 60_000).toBe(5);
    await endedAgo(o.claim_id, 6);
    const back = (await rexOffer())!;
    await w.hostClaimActivate(env.ctx, rex(), back.claim_id);
    await w.report(env.ctx, rex(), back.claim_id, { outcome: "idle" });
  });

  test("an image posted to the lead through the project reaches its wake as a file", async () => {
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const f = await files.upload(env.ctx, ada, { name: "shot.png", mime: "image/png", bytes: PNG, target: await files.uploadTarget(env.ctx, ada, { thread: lt }) });
    // A message may be only the image.
    await content.leadMessage(env.ctx, ada, "comms", "", [f.id]);
    const o = (await rexOffer())!;
    expect(o.files?.map((x) => x.id)).toContain(f.id);
    expect(o.continuation!.files!.map((x) => x.id)).toEqual([f.id]);
    await w.hostClaimActivate(env.ctx, rex(), o.claim_id);
    await w.report(env.ctx, rex(), o.claim_id, { outcome: "idle" });
    // Without text or a file there is nothing to send.
    expect(code(await fails(content.leadMessage(env.ctx, ada, "comms", "")))).toBe("missing_body");
  });

  test("a new post from a member brings a failing lead's next wake forward to 5 minutes, once per post; a digest or a system post does not", async () => {
    const state = async () => (await content.getProject(env.ctx, ada, "comms")).lead_state!;
    const pause = async () => { const s = await state(); return (s.retry_at!.getTime() - s.at.getTime()) / 60_000; };
    // Every post so far, this one too, well before the wakes below end (each end is moved back in time).
    await content.leadMessage(env.ctx, ada, "comms", "Still there?");
    await env.sql`update messages set created_at = created_at - interval '3 hours' where thread_id = ${lt}`;
    let o: w.Offer | null = null;
    for (let i = 0; i < 5; i++) {
      if (o) await endedAgo(o.claim_id, 31);
      o = (await rexOffer())!;
      await w.report(env.ctx, rex(), o.claim_id, { outcome: "run_failed", error: "down" });
    }
    expect(await pause()).toBe(30);
    await endedAgo(o!.claim_id, 10);
    // A feed digest and a post by the system are not a member's: the long pause holds.
    await env.sql`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body) values ('ms_ldcommsdigest', ${lt}, 'system', null, 'trusted', 'digest', 'A digest.')`;
    await env.sql`insert into lead_digests (message_id, events) values ('ms_ldcommsdigest', ${env.sql.json([] as never)})`;
    await env.sql`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body) values ('ms_ldcommssystem', ${lt}, 'system', null, 'trusted', 'post', 'A system note.')`;
    expect(await pause()).toBe(30);
    expect(await rexOffer()).toBeNull();
    // A member's new post: the next wake comes 5 minutes after it.
    const ping = await content.leadMessage(env.ctx, ada, "comms", "Ping.");
    const [posted] = await env.sql<{ at: Date }[]>`select created_at at from messages where id = ${ping.message}`;
    expect(((await state()).retry_at!.getTime() - posted!.at.getTime()) / 60_000).toBe(5);
    expect(await rexOffer()).toBeNull();
    await env.sql`update messages set created_at = now() - interval '6 minutes' where id = ${ping.message}`;
    const retry = (await rexOffer())!;
    expect(prompts(retry)).toContain("Ping.");
    // That retry fails too, and nothing new is posted: back to the long pause, never a loop.
    await w.report(env.ctx, rex(), retry.claim_id, { outcome: "run_failed", error: "down" });
    expect(await pause()).toBe(30);
    // "Ping." came before that wake, wherever its end is moved.
    await env.sql`update messages set created_at = created_at - interval '3 hours' where id = ${ping.message}`;
    await endedAgo(retry.claim_id, 10);
    expect(await rexOffer()).toBeNull();
    await endedAgo(retry.claim_id, 31);
    const ok = (await rexOffer())!;
    await w.hostClaimActivate(env.ctx, rex(), ok.claim_id);
    await w.report(env.ctx, rex(), ok.claim_id, { outcome: "idle" });
  });

  test("a very long streak of failed wakes still pauses 30 minutes: no overflow for the offer or the project page", async () => {
    await content.leadMessage(env.ctx, ada, "comms", "After a long outage.");
    const o = (await rexOffer())!;
    await w.report(env.ctx, rex(), o.claim_id, { outcome: "run_failed", error: "down" });
    // 1,100 more ended run_failed wakes in a row, the newest last.
    const cols = (await env.sql<{ c: string }[]>`select column_name c from information_schema.columns where table_name = 'claims' and column_name not in ('id', 'created_at')`).map((r) => r.c);
    await env.sql.unsafe(`insert into claims (id, created_at, ${cols.join(", ")})
      select c.id || '_' || g, c.created_at + g * interval '1 millisecond', ${cols.map((x) => `c.${x}`).join(", ")} from claims c, generate_series(1, 1100) g where c.id = $1`, [o.claim_id]);
    const s = (await content.getProject(env.ctx, ada, "comms")).lead_state!;
    expect(s).toMatchObject({ state: "failed", reason: "run_failed" });
    expect((s.retry_at!.getTime() - s.at.getTime()) / 60_000).toBe(30);
    expect(await rexOffer()).toBeNull();
    await env.sql`update claims set ended_at = now() - interval '31 minutes' where thread_id = ${lt} and kind = 'lead' and ended_at > now() - interval '31 minutes'`;
    const back = (await rexOffer())!;
    expect(prompts(back)).toContain("After a long outage.");
    await w.hostClaimActivate(env.ctx, rex(), back.claim_id);
    await w.report(env.ctx, rex(), back.claim_id, { outcome: "idle" });
  });

  test("mue lead --file: the file is uploaded for the lead thread and reaches the wake, with text or alone", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, ada.memberId, "cli");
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
    const attached = async (out: string) => {
      const message = out.split(" ")[0]!;
      return { message, files: (await env.sql<{ id: string; name: string }[]>`select id, name from files where message_id = ${message}`) };
    };
    try {
      await Bun.write(`${dir}/x.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]));
      await Bun.write(`${dir}/y.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 2]));
      const withText = await mue("lead", "comms", "See the screenshot.", "--file", `${dir}/x.png`);
      expect(withText.exit).toBe(0);
      expect(withText.out).toContain(`posted to ${lt}`);
      const a = await attached(withText.out);
      expect(a.files.map((f) => f.name)).toEqual(["x.png"]);
      const alone = await mue("lead", "comms", "--file", `${dir}/y.png`);
      expect(alone.exit).toBe(0);
      expect(alone.out).toContain(`posted to ${lt}`);
      const b = await attached(alone.out);
      expect(b.files.map((f) => f.name)).toEqual(["y.png"]);
      expect((await env.sql<{ body: string }[]>`select body from messages where id = ${b.message}`)[0]!.body).toBe("");
      // Without text or a file there is nothing to send.
      expect((await mue("lead", "comms")).exit).toBe(2);
      const o = (await rexOffer())!;
      const ids = [a.files[0]!.id, b.files[0]!.id];
      expect(o.files!.map((f) => f.id)).toEqual(expect.arrayContaining(ids));
      expect(o.continuation!.files!.map((f) => f.id)).toEqual(ids);
      expect(o.continuation!.prompt).toContain("See the screenshot.");
      await w.hostClaimActivate(env.ctx, rex(), o.claim_id);
      await w.report(env.ctx, rex(), o.claim_id, { outcome: "idle" });
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  });

  test("making a lead's agent an admin in an unrestricted channel says its lead acts there as a member; it still wakes", async () => {
    const r = await setRole(env.ctx, ada, "rex", "admin");
    try {
      expect(r.warnings).toEqual(["@rex leads comms in #leads, which is not restricted; its lead acts there as a member, not as an admin."]);
      // It still wakes: the project page shows no problem.
      expect((await content.getProject(env.ctx, ada, "comms")).lead_problem).toBeNull();
      // A configuration merge that caps no new lead says nothing.
      const rexFile = (await active(env.ctx)).files["people/members/rex.yaml"]!;
      const d = await createDraft(env.ctx, ada.memberId, { "people/members/rex.yaml": `${rexFile.trimEnd()}\n# still admin\n` }, "comment");
      expect((await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).warnings).toBeUndefined();
    } finally {
      expect((await setRole(env.ctx, ada, "rex", "member")).warnings).toBeUndefined();
    }
    // The same change as a configuration merge warns as well.
    const rexFile = (await active(env.ctx)).files["people/members/rex.yaml"]!;
    const d = await createDraft(env.ctx, ada.memberId, { "people/members/rex.yaml": rexFile.replace("role: member", "role: owner") }, "promote");
    try {
      expect((await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).warnings).toEqual([
        "@rex leads comms in #leads, which is not restricted; its lead acts there as a member, not as an owner.",
      ]);
    } finally {
      await apply({ "people/members/rex.yaml": rexFile });
    }
    expect((await content.getProject(env.ctx, ada, "comms")).lead_problem).toBeNull();
  });

  test("a merge that moves leads: from a restricted channel to an existing unrestricted one warns, and names only its own changes", async () => {
    const snap0 = await active(env.ctx);
    const install = snap0.files["ops/installation.yaml"]!;
    const run = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
    const rexFile = snap0.files["people/members/rex.yaml"]!;
    const piaFile = snap0.files["people/members/pia.yaml"]!;
    await apply({ "channels/hush/channel.yaml": `schema: 1\nid: ch_hush\ntitle: Hush\naccess:\n  restricted: true\n${run}`, "ops/installation.yaml": install.replace("leads: leads", "leads: hush") });
    try {
      expect((await w.getThread(env.sql, lt)).channel_id).toBe("ch_hush");
      // An admin agent may lead from a restricted channel: nothing to say.
      expect((await setRole(env.ctx, ada, "rex", "admin")).warnings).toBeUndefined();
      // Back to #leads, which already exists and is not restricted: rex's lead acts there as a member, and the merge says so.
      const back = await createDraft(env.ctx, ada.memberId, { "ops/installation.yaml": install }, "leads back");
      const moved = await mergeDraft(env.ctx, ada, back.id, back.version, back.diff_hash);
      expect((await w.getThread(env.sql, lt)).channel_id).toBe("ch_leads");
      expect(moved.warnings).toContain("@rex leads comms in #leads, which is not restricted; its lead acts there as a member, not as an admin.");
      // The next merge caps pia's lead alone: rex's, capped before it, is not its to report.
      await project("pia-lead", "pia");
      const promote = await createDraft(env.ctx, ada.memberId, { "people/members/pia.yaml": piaFile.replace("role: member", "role: admin") }, "promote pia");
      const said = (await mergeDraft(env.ctx, ada, promote.id, promote.version, promote.diff_hash)).warnings!;
      expect(said).toContain("@pia leads pia-lead in #leads, which is not restricted; its lead acts there as a member, not as an admin.");
      expect(said.filter((x) => x.startsWith("@rex"))).toEqual([]);
    } finally {
      await apply({ "people/members/rex.yaml": rexFile, "people/members/pia.yaml": piaFile, "ops/installation.yaml": install });
    }
    expect((await content.getProject(env.ctx, ada, "comms")).lead_problem).toBeNull();
  });

  test("a merge's warnings name only lead channels its actor may read, as that actor acts (a capped claim as a member)", async () => {
    const snap0 = await active(env.ctx);
    const rexFile = snap0.files["people/members/rex.yaml"]!;
    // Ada reads #quiet only as an owner: no grant names her.
    await apply({
      "channels/quiet/channel.yaml": "schema: 1\nid: ch_quiet\ntitle: Quiet\naccess:\n  grants:\n    read: [member:rex]\n    post: [member:rex]\n",
      "people/members/rex.yaml": rexFile.replace("role: member", "role: admin"),
    });
    const snap = await active(env.ctx);
    try {
      // Only the projection moves comms' lead thread there, enough for the warning's read rule.
      await env.sql`update threads set channel_id = 'ch_quiet' where id = ${lt}`;
      const said = (actor: Actor) => tx(env.sql, (t) => leadsCappedBy(t, new Set(), snap, actor));
      expect(await said(ada)).toContain("@rex leads comms in #quiet, which is not restricted; its lead acts there as a member, not as an admin.");
      expect((await said({ memberId: id("bob"), sessionKind: "cli" })).filter((x) => x.includes("comms"))).toEqual([]);
      // Ada's claim in an unrestricted channel acts as a member (ADR 0013): it does not hear of a channel it cannot read.
      expect((await said({ memberId: id("ada"), sessionKind: "claim", claimId: "cl_capped", claimChannel: "ch_quiet" })).filter((x) => x.includes("comms"))).toEqual([]);
    } finally {
      await env.sql`update threads set channel_id = 'ch_leads' where id = ${lt}`;
      await apply({ "people/members/rex.yaml": rexFile });
    }
  });
});

// A lead thread lives as long as its project: a wake gets only the files no finished wake of its
// agent was given, on the posts its prompt shows. An earlier file is named on its post, never sent again.
describe("lead wake files", () => {
  const fay = () => id("fay");
  const lt = { id: "" };
  let n = 0;
  /** Ada posts an image to the lead, with or without text. */
  const shot = async (name: string, text = "") => {
    const f = await files.upload(env.ctx, ada, { name, mime: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, ++n]), target: await files.uploadTarget(env.ctx, ada, { thread: lt.id }) });
    await content.leadMessage(env.ctx, ada, "wakefiles", text, [f.id]);
    return f;
  };
  const ids = (fs: { id: string }[] | undefined) => (fs ?? []).map((f) => f.id);
  const finish = async (o: w.Offer, agent = "fay") => {
    await w.hostClaimActivate(env.ctx, id(agent), o.claim_id);
    await w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
  };
  /** The lead's own session ends its live wake with `too_long`: the next wake starts a fresh conversation. */
  const tooLong = async (o: w.Offer) => {
    await w.hostClaimActivate(env.ctx, fay(), o.claim_id);
    await w.exitThread(env.ctx, { memberId: fay(), sessionKind: "cli" }, lt.id, { exit: "too_long" });
    expect(await claimOf(o.claim_id)).toMatchObject({ end_reason: "lead_fresh" });
  };
  const stub = (f: { id: string; name: string }) => `📎 ${f.name} (image/png, 12 B) ${f.id}: \`mue file ${f.id} --output <path>\``;

  beforeAll(async () => {
    await apply({
      "people/members/fay.yaml": "id: mb_ldfay\nname: Fay\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
      "people/members/gus.yaml": "id: mb_ldgus\nname: Gus\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    });
    env.snap = await active(env.ctx);
    for (const h of ["fay", "gus"]) {
      await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id(h)}, ${env.sql.json({
        workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
      } as never)}, now())`;
    }
    lt.id = await project("wakefiles", "fay");
    await finish((await leadOffer("fay"))!);
  });

  test("an image a finished wake saw is not sent again after too_long; its post names it; a new image is the only one sent", async () => {
    const old = await shot("old.png", "Look at this.");
    const o1 = (await leadOffer("fay"))!;
    expect(ids(o1.files)).toEqual([old.id]);
    expect(ids(o1.continuation!.files)).toEqual([old.id]);
    expect(o1.prompt).not.toContain("📎");
    await tooLong(o1);

    // A text-only post: nothing to download or attach, and the old post names its file.
    await content.leadMessage(env.ctx, ada, "wakefiles", "Text only.");
    const o2 = (await leadOffer("fay"))!;
    expect(o2.continuation).toBeUndefined();
    expect(o2.files ?? []).toEqual([]);
    expect(o2.prompt).toContain(`Look at this.\n${stub(old)}`);
    await tooLong(o2);

    // A new image right after too_long: only it is sent; the old one is still only named.
    const fresh = await shot("new.png");
    const o3 = (await leadOffer("fay"))!;
    expect(o3.continuation).toBeUndefined();
    expect(ids(o3.files)).toEqual([fresh.id]);
    expect(o3.prompt).toContain(stub(old));
    expect(o3.prompt).not.toContain(stub(fresh));
    await finish(o3);
  });

  test("a continued wake, by delta or resent in full after a step change, gets only its new files", async () => {
    await content.leadMessage(env.ctx, ada, "wakefiles", "Just text.");
    const o1 = (await leadOffer("fay"))!;
    expect(o1.continuation).toBeDefined();
    expect(o1.continuation!.files).toEqual([]);
    expect(o1.files ?? []).toEqual([]); // what a full resend (the step changed) would download
    await finish(o1);

    // The goal changes, so the wrapper resends the full prompt: still no earlier file.
    await content.editProject(env.ctx, ada, "wakefiles", { set: { goal: "Make wakefiles lighter." } });
    const added = await shot("added.png", "One more.");
    const o2 = (await leadOffer("fay"))!;
    expect(o2.step).not.toBe(o1.step);
    expect(ids(o2.continuation!.files)).toEqual([added.id]);
    expect(ids(o2.files)).toEqual([added.id]);
    expect(o2.prompt).toContain("📎 old.png");
    await finish(o2);
  });

  test("a wake that does not finish keeps its files unseen: the retry gets them", async () => {
    const f = await shot("retry.png");
    const o = (await leadOffer("fay"))!;
    expect(ids(o.files)).toEqual([f.id]);
    await w.report(env.ctx, fay(), o.claim_id, { outcome: "run_failed", error: "boom" });
    await env.sql`update claims set ended_at = now() - interval '6 minutes' where id = ${o.claim_id}`;
    const again = (await leadOffer("fay"))!;
    expect(ids(again.files)).toEqual([f.id]);
    expect(ids(again.continuation!.files)).toEqual([f.id]);
    await finish(again);
  });

  test("a new lead agent gets no file whose post scrolled out of its prompt, and the files on what it shows", async () => {
    const gone = await shot("gone.png", "Before the long post.");
    await content.leadMessage(env.ctx, ada, "wakefiles", `A long post. ${"x".repeat(7000)}`);
    const last = await shot("last.png");
    await content.editProject(env.ctx, ada, "wakefiles", { set: { lead: "gus" } });
    const o = (await leadOffer("gus"))!;
    expect(o.thread.id).toBe(lt.id);
    expect(o.continuation).toBeUndefined();
    // Gus has seen nothing, but only last.png's post is shown: no file Fay was given, and not gone.png.
    expect(ids(o.files)).toEqual([last.id]);
    expect(o.prompt).not.toContain(gone.id);
    expect(o.prompt).not.toContain("📎");
    await finish(o, "gus");
  });

  test("an ordinary work thread still gets every file on a fresh claim", async () => {
    const a = await files.upload(env.ctx, ada, { name: "a.txt", mime: "text/plain", bytes: new Uint8Array([1]), target: await files.uploadTarget(env.ctx, ada, { channel: "dev/implement" }) });
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Files on work", body: "See a.", files: [a.id] });
    const o1 = (await w.offer(env.ctx, id("claude"), th.id))!;
    expect(ids(o1.files)).toEqual([a.id]);
    await w.hostClaimActivate(env.ctx, id("claude"), o1.claim_id);
    const b = await files.upload(env.ctx, ada, { name: "b.txt", mime: "text/plain", bytes: new Uint8Array([2]), target: await files.uploadTarget(env.ctx, ada, { thread: th.id }) });
    await w.reply(env.ctx, ada, th.id, "And b.", false, [b.id]);
    await w.release(env.ctx, ada, th.id);
    const o2 = (await w.offer(env.ctx, id("claude"), th.id))!;
    expect(ids(o2.files).sort()).toEqual([a.id, b.id].sort());
  });
});

describe("a worker class never leads (ADR 0014)", () => {
  test("an agent that already leads is made a worker class: its pending and live wakes and its lead session are refused", async () => {
    // Naming a worker class a lead is refused (leadAssignment); this is the other way in: `fleet:` added to a lead.
    const plain = "id: mb_ldfleety\nname: Fleety\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n";
    await apply({ "people/members/fleety.yaml": plain });
    env.snap = await active(env.ctx);
    await env.sql`insert into hosts (member_id, adverts) values (${id("fleety")}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)})`;
    await project("conv-live", "fleety");
    await project("conv-pending", "fleety");
    const { offer } = await wake("fleety");
    const host = await createSession(env.ctx, id("fleety"), "host");
    const app = buildApp(env.ctx);
    const agentSessionCall = () => app.fetch(new Request("http://test/v1/host/agent-session", { method: "POST", headers: { authorization: `Bearer ${host}`, "content-type": "application/json" }, body: "{}" }));
    expect((await agentSessionCall()).status).toBe(200);
    try {
      await apply({ "people/members/fleety.yaml": `${plain}fleet: { max: 2 }\n` });
      env.snap = await active(env.ctx);
      // The pending project's wake is never offered, to the permanent wrapper either.
      expect(await leadOffer("fleety")).toBeNull();
      // The live wake ends at its next heartbeat, as any wake whose admission is gone.
      expect((await w.heartbeat(env.ctx, id("fleety"), [{ claim_id: offer.claim_id }])).claims[0]).toMatchObject({ claim_status: "ended", end_reason: "lead_revoked", cancel: true });
      // No lead session either, through the route its wrapper calls or directly.
      const r = await agentSessionCall();
      expect([r.status, ((await r.json()) as { code: string }).code]).toEqual([403, "not_a_lead"]);
      expect(code(await fails(agentSession(env.ctx, id("fleety"))))).toBe("not_a_lead");
    } finally {
      await apply({ "people/members/fleety.yaml": plain });
      env.snap = await active(env.ctx);
    }
    // Taken off again, it leads as before.
    expect((await leadOffer("fleety"))?.lead?.project).toMatch(/^conv-/);
  });

  test("a lead session queued behind the agent's row lock sees fleet: committed meanwhile: 403, nothing issued; unconverted, it is issued", async () => {
    const plain = "id: mb_ldqueued\nname: Queued\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n";
    await apply({ "people/members/queued.yaml": plain });
    env.snap = await active(env.ctx);
    await env.sql`insert into hosts (member_id) values (${id("queued")})`; // its permanent wrapper, which takes leads
    await project("conv-queued", "queued");
    const host = await createSession(env.ctx, id("queued"), "host");
    const app = buildApp(env.ctx);
    const call = async () => {
      const r = await app.fetch(new Request("http://test/v1/host/agent-session", { method: "POST", headers: { authorization: `Bearer ${host}`, "content-type": "application/json" }, body: "{}" }));
      return { status: r.status, json: (await r.json()) as { code?: string; token?: string } };
    };
    const issued = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from sessions where member_id = ${id("queued")} and device = 'wrapper:leads'`)[0]!.n;
    /** Hold the agent's row, queue the call behind it, apply `files` while it waits, then let go. */
    const queuedAcross = async (files: Record<string, string>) => {
      let release!: () => void;
      let locked!: () => void;
      const held = new Promise<void>((r) => (locked = r));
      const side = env.sql.begin(async (t) => {
        await t`select 1 from members where id = ${id("queued")} for update`;
        locked();
        await new Promise<void>((r) => (release = r));
      });
      await held;
      try {
        const before = await issued();
        const pending = call();
        const waiting = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and query ilike '%select disabled_at from members where id = $1 for update%'`)[0]!.n;
        for (let i = 0; i < 200 && (await waiting()) !== 1; i++) await Bun.sleep(10);
        expect(await waiting()).toBe(1);
        await apply(files); // commits while the call waits
        env.snap = await active(env.ctx);
        release();
        await side;
        return { res: await pending, added: (await issued()) - before };
      } finally {
        release?.();
        await side.catch(() => {});
      }
    };
    try {
      // Control: a change that does not convert it; the queued call is issued.
      const control = await queuedAcross({ "people/members/queued.yaml": plain.replace("name: Queued", "name: Still queued") });
      expect([control.res.status, !!control.res.json.token, control.added]).toEqual([200, true, 1]);
      // fleet: committed while it waited: refused on the configuration read under the lock, and no session row written.
      const converted = await queuedAcross({ "people/members/queued.yaml": `${plain}fleet: { max: 2 }\n` });
      expect([converted.res.status, converted.res.json.code, converted.added]).toEqual([403, "not_a_lead", 0]);
      expect((await env.sql`select 1 from sessions where member_id = ${id("queued")} and device = 'wrapper:leads' and revoked_at is null`).length).toBe(0);
    } finally {
      await apply({ "people/members/queued.yaml": plain });
      env.snap = await active(env.ctx);
    }
  });
});
