// Run overrides (ADR 0023): `mue override` puts another whole run on a thread, or on a lineage's later steps, judged in
// each channel; `overflow` agents are reached by an override alone; `ops.run_override: deny` keeps them out; a lead's
// `lead_run` and a template's `run`; what `why` says; the rollback.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { can, type Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { droppedOverrides } from "../src/domain/run-adapters.ts";
import { agentSession, authenticate, createSession } from "../src/server/auth.ts";
import { active, createDraft, dropRunOverrides, mergeDraft, snapshotFor } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { actInWake } from "../src/server/leadlane.ts";
import { why } from "../src/server/ops.ts";
import { overrideRun } from "../src/server/override.ts";
import { liveClaim } from "../src/server/secrets.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const id = (h: string) => env.snap.byHandle.get(h)!;
const as = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof Problem ? e : Promise.reject(e)));
const code = async (p: Promise<unknown>) => (await refusal(p))?.code;

const CLAUDE = "claudeAgent:claude-opus-5-5:high", NEON = "antigravity:gemini-4-neon:default", SOL = "codex:gpt-6.1-sol:high";
const run = (key: string) => { const [provider, model, effort] = key.split(":") as [string, string, string]; return { adapter: "t3code", provider, model, effort }; };
const PROCESS = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done: { kind: settle, description: done }\n";
const next = (to: string) => `    next:\n      kind: settle\n      description: on\n      create:\n        - { id: next, channel: ../${to}, title: "Next: {{thread.title}}" }\n    fork:\n      kind: settle\n      description: a new lineage\n      create:\n        - { id: fork, channel: ../${to}, title: "Fork: {{thread.title}}", new_lineage: true }\n`;
const channel = (name: string, o: { ops?: string; exits?: string; grants?: string } = {}) =>
  `schema: 1\nid: ch_ov${name}\ntitle: ${name}\n${o.ops ? `ops:\n${o.ops}` : ""}${PROCESS}${o.exits ?? ""}access:\n  grants:\n    read: [all]\n    post: [all]\n    reply: [all]\n${o.grants ?? "    work: [member:claude-a]\n    overflow: [member:neon-a]\n"}`;
const member = (h: string, kind: string, more = "") => `id: mb_ov${h.replace(/-/g, "")}\nname: ${h}\nkind: ${kind}\nrole: member\nteams: [${kind === "agent" ? "agents" : "people"}]\n${kind === "agent" ? "steward: ada\n" : ""}${more}`;
const advert = (...keys: string[]) => ({ workspaces: ["monorepo"], capacity: 50, scripts: true, runs: keys.map((k) => { const r = run(k); return { provider: r.provider, model: r.model, ...(r.effort === "default" ? {} : { efforts: [r.effort] }) }; }) });

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "override test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const post = async (ch: string, by = ada, projects: string[] = []) => (await w.postRoot(env.ctx, by, ch, { title: `Work in ${ch}`, body: "Do it.", ...(projects.length ? { projects } : {}) })).id;
const row = async (th: string) => (await env.sql<{ run_key: string; run_override: { layer: string; by: string } | null; state: string; resume_host_id: string | null; channel_id: string; updated_at: Date; version: number }[]>`select * from threads where id = ${th}`)[0]!;
const childOf = async (th: string) => (await env.sql<{ id: string }[]>`select id from threads where parent_id = ${th} order by created_at desc limit 1`)[0]!.id;
const offerTo = (h: string, th: string | null = null) => w.offer(env.ctx, id(h), th);
/** An agent's claim on a thread it is offered. */
async function claimBy(h: string, th: string): Promise<{ actor: Actor; run: any; claim: string }> {
  const o = await offerTo(h, th);
  if (!o?.claim_token) throw new Error(`no offer of ${th} to ${h}`);
  const { actor } = await authenticate(env.ctx, o.claim_token);
  await w.claim(env.ctx, actor, th);
  return { actor, run: o.run, claim: o.claim_id };
}
const set = (th: string, key: string, lineage = false, by = ada) => overrideRun(env.ctx, by, th, { run: run(key), lineage });
const clear = (th: string, lineage = false, by = ada) => overrideRun(env.ctx, by, th, { run: null, lineage });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/members/mia.yaml": member("mia", "human"),
    "people/members/bob.yaml": member("bob", "human"),
    "people/members/op.yaml": member("op", "human", "capabilities: [operator]\n"),
    "people/members/claude-a.yaml": member("claude-a", "agent", "manager: mia\n"),
    "people/members/neon-a.yaml": member("neon-a", "agent", "manager: mia\n"),
    "people/members/sol-a.yaml": member("sol-a", "agent"),
    "people/members/lead-a.yaml": member("lead-a", "agent"),
    "channels/shop/channel.yaml": "schema: 1\nid: ch_ovshop\ntitle: Shop\n",
    "channels/shop/build/channel.yaml": channel("build", { exits: next("review"), grants: "    work: [member:claude-a]\n    overflow: [member:neon-a]\n    admin: [member:bob]\n" }),
    "channels/shop/review/channel.yaml": channel("review", { exits: next("locked") }),
    "channels/shop/locked/channel.yaml": channel("locked", { ops: "  run_override: deny\n", exits: next("build") }),
    "channels/shop/locked/deep/channel.yaml": channel("deep"),
    "channels/shop/mine/channel.yaml": channel("mine", { ops: "  runs_on: owner\n", exits: next("mine"), grants: "    work: [member:claude-a, member:bob-a]\n    overflow: [member:neon-a]\n" }),
    // Bob cannot read this one, nor #shop/mine's agents run for him: his own agent is bob-a.
    "channels/shop/secret/channel.yaml": channel("secret").replaceAll("[all]", "[member:claude-a, member:neon-a]"),
    "people/members/bob-a.yaml": member("bob-a", "agent", "manager: bob\n"),
    "channels/shop/people/channel.yaml": "schema: 1\nid: ch_ovpeople\ntitle: People\nprocess:\n  exits:\n    done: { kind: settle, description: done }\n",
    "channels/shop/leads/channel.yaml": channel("leads", { grants: "    work: []\n" }),
  });
  const ad = { "claude-a": advert(CLAUDE), "neon-a": advert(CLAUDE, NEON), "sol-a": advert(SOL), "lead-a": advert(CLAUDE, NEON), "bob-a": advert(CLAUDE) };
  for (const [h, a] of Object.entries(ad)) await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id(h)}, ${env.sql.json(a as never)}, now())`;
});
afterAll(() => env.close());
// No test leaves ready work another one's untargeted offer would pick up.
beforeEach(async () => {
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed', 'waiting', 'blocked')`;
});

describe("the configuration", () => {
  const problems = (files: Files) => { try { compile("cf_test", { ...env.snap.files, ...files }); return ""; } catch (e) { if (e instanceof ConfigError) return e.message; throw e; } };
  test("overflow is a grant that gives nothing else, not even through a manager; restricted channels keep it as written", async () => {
    const ch = env.snap.channels.get("ch_ovbuild")!;
    expect(ch.grants.overflow).toEqual(["member:neon-a"]);
    const locked = compile("cf_test", { ...env.snap.files, "channels/shop/build/channel.yaml": env.snap.files["channels/shop/build/channel.yaml"]!.replace("access:\n", "access:\n  restricted: true\n") });
    const r = locked.channels.get("ch_ovbuild")!;
    expect([r.grants.overflow, r.grants.read]).toEqual([["member:neon-a"], ["role:admin"]]);
    for (const k of ["read", "claim", "work", "overflow"] as const) expect(can(locked, as("neon-a"), k, r)).toBe(false);
    expect([can(env.snap, as("neon-a"), "claim", ch), can(env.snap, as("neon-a"), "work", ch), can(env.snap, as("neon-a"), "overflow", ch), can(env.snap, as("mia"), "overflow", ch)]).toEqual([false, false, true, false]);
    expect(problems({ "channels/shop/build/channel.yaml": env.snap.files["channels/shop/build/channel.yaml"]!.replace("member:neon-a", "member:nobody") })).toContain("grant overflow: unknown member 'nobody'");
  });
  test("both keys are inherited, and a sub-channel sets its own", () => {
    expect(env.snap.channels.get("ch_ovdeep")!.ops.run_override).toBe("deny");
    const own = compile("cf_test", { ...env.snap.files, "channels/shop/locked/deep/channel.yaml": channel("deep", { ops: "  run_override: allow\n", grants: "    work: []\n" }) }).channels.get("ch_ovdeep")!;
    expect([own.ops.run_override, own.grants.overflow]).toEqual(["allow", ["member:neon-a"]]);
    expect(problems({ "channels/shop/locked/deep/channel.yaml": channel("deep", { ops: "  run_override: never\n" }) })).toContain("run_override");
  });
  test("a lead template names a whole run, by process.run's rules and never beside model or effort", () => {
    const t = (fm: string) => problems({ "policies/leads/x.md": `---\ntitle: X\ndescription: d\n${fm}---\nLead.\n` });
    expect(t("run: { adapter: t3code, provider: antigravity, model: gemini-4-neon }\n")).toBe("");
    expect(t("run: { provider: antigravity, model: gemini-4-neon }\n")).toContain("adapter");
    expect(t("run: { adapter: antigravity, model: m }\n")).toContain("run.adapter: antigravity is not available on this server yet");
    expect(t("run: { adapter: t3code, provider: any, model: m }\n")).toContain("'any' is not a provider");
    expect(t("model: opus\nrun: { adapter: t3code, provider: antigravity, model: gemini-4-neon }\n")).toContain("leave model and effort out");
  });
});

describe("an override on one thread", () => {
  test("another whole run starts it, on an overflow agent; the workspace, worktree and runtime_mode stay the channel's", async () => {
    const th = await post("shop/build");
    expect(await set(th, NEON)).toEqual({ thread: th, run_key: NEON, options: {}, layer: "thread", threads: [], skipped: [] });
    expect(await offerTo("claude-a", th)).toBeNull();
    const c = await claimBy("neon-a", th);
    expect(c.run).toEqual({ workspace: "monorepo", provider: "antigravity", model: "gemini-4-neon", effort: "default", worktree: false });
    // Its secrets and files go through the same policy as its offer.
    expect((await liveClaim(env.ctx, id("neon-a"), c.claim)).id).toBe(c.claim);
    expect(await env.sql`select payload from events where kind = 'thread.run_overridden' and thread_id = ${th}`).toMatchObject([{ payload: { from: CLAUDE, to: NEON, layer: "thread" } }]);
    // The next step runs on its channel's own run.
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    expect(await row(await childOf(th))).toMatchObject({ run_key: CLAUDE, run_override: null });
  });

  test("an overflow agent is never dispatched to on its own, though it offers the channel's run", async () => {
    const plain = await post("shop/build");
    expect(await offerTo("neon-a")).toBeNull();
    expect(await offerTo("neon-a", plain)).toBeNull();
    // Beside a thread that is overridden, it takes that one only.
    const over = await post("shop/build");
    await set(over, CLAUDE);
    expect((await offerTo("neon-a"))?.thread.id).toBe(over);
    expect(await offerTo("neon-a")).toBeNull();
    expect((await offerTo("claude-a"))?.thread.id).toBe(plain);
  });

  test("a run nobody who may take it offers is refused, with what is offered; so is one that is not a run", async () => {
    const th = await post("shop/build");
    const e = await refusal(set(th, SOL));
    expect([e?.status, e?.code, e?.extra["offered"]]).toEqual([409, "run_not_offered", [NEON, CLAUDE]]);
    expect(e!.message).toContain(`offered: ${NEON}, ${CLAUDE}`);
    expect(await code(set(th, "antigravity:gemini-4-neon:high"))).toBe("run_not_offered");
    for (const bad of [{ provider: "any", model: "m" }, { model: "m" }, { provider: "a", model: "m", workspace: "other" }, { adapter: "devin", model: "m" }, { adapter: "x", provider: "a", model: "m" }, { provider: "a", model: "m", runtime_mode: "full-access" }]) {
      expect(await code(overrideRun(env.ctx, ada, th, { run: bad as never }))).toBe("bad_run");
    }
    expect((await row(th)).run_key).toBe(CLAUDE);
    // Staged, only the agent it is staged for counts.
    await w.runThread(env.ctx, ada, th, { for: "sol-a" });
    expect((await refusal(set(th, NEON)))?.extra["offered"]).toEqual([SOL]);
    await set(th, SOL);
    expect((await claimBy("sol-a", th)).run).toMatchObject({ provider: "codex" });
  });

  test("a pruned wrapper, a suspended agent, another workspace and a runtime_mode ceiling offer nothing", async () => {
    const th = await post("shop/build");
    const host = (patch: any) => env.sql`update hosts set ${env.sql(patch)} where member_id = ${id("neon-a")}`;
    const neon = advert(CLAUDE, NEON);
    await host({ pruned_at: new Date() });
    expect(await code(set(th, NEON))).toBe("run_not_offered");
    await host({ pruned_at: null, adverts: env.sql.json({ ...neon, workspaces: ["other"] } as never) });
    expect(await code(set(th, NEON))).toBe("run_not_offered");
    await host({ adverts: env.sql.json(neon as never) });
    await env.sql`update members set disabled_at = now() where id = ${id("neon-a")}`;
    expect(await code(set(th, NEON))).toBe("run_not_offered");
    await env.sql`update members set disabled_at = null where id = ${id("neon-a")}`;
    // Offline or draining is only for now.
    await host({ draining_at: new Date(), last_seen_at: new Date(0) });
    await set(th, NEON);
    await host({ draining_at: null, last_seen_at: new Date() });
  });

  test("--clear gives the channel's run back; a claimed, finished or people's thread is refused", async () => {
    const th = await post("shop/build");
    expect(await code(clear(th))).toBe("not_overridden");
    await set(th, NEON);
    expect(await clear(th)).toMatchObject({ run_key: CLAUDE, layer: "channel" });
    expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: null });
    const c = await claimBy("claude-a", th);
    expect((await refusal(set(th, NEON)))?.extra["try"]).toBe(`mue release ${th}`);
    await w.exitThread(env.ctx, c.actor, th, { exit: "done" });
    expect(await code(set(th, NEON))).toBe("state_changed");
    expect(await code(set(await post("shop/people"), NEON))).toBe("nothing_to_run");
  });

  test("a wrapper's pin goes with the run it cannot continue", async () => {
    const th = await post("shop/build");
    await env.sql`update threads set resume_host_id = ${id("claude-a")}, affinity_until = now() + interval '1 day' where id = ${th}`;
    await set(th, NEON);
    expect((await row(th)).resume_host_id).toBeNull();
    expect((await claimBy("neon-a", th)).run.provider).toBe("antigravity");
  });

  test("an offer made before the run changed does not start", async () => {
    const th = await post("shop/build");
    await set(th, NEON);
    const o = await offerTo("neon-a", th);
    const file = "channels/shop/build/channel.yaml", was = env.snap.files[file]!;
    await apply({ [file]: was.replace("title: build\n", "title: build\nops:\n  run_override: deny\n") });
    expect(await code(w.hostClaimActivate(env.ctx, id("neon-a"), o!.claim_id))).toBe("offer_lapsed");
    expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: null, state: "ready" });
    expect(await offerTo("neon-a", th)).toBeNull();
    await apply({ [file]: was });
  });

  test("a re-pin keeps it on the new configuration; why asks for one only when the run or workspace moved on", async () => {
    const th = await post("shop/build");
    await set(th, NEON);
    const file = "channels/shop/build/channel.yaml", was = env.snap.files[file]!;
    await apply({ [file]: was.replace("effort: high", "effort: low") });
    expect((await why(env.ctx, ada, th)).repin).toBeNull();
    await apply({ [file]: was.replace("workspace: monorepo", "workspace: other") });
    expect((await why(env.ctx, ada, th)).repin).toMatchObject({ to: { run_key: NEON, workspace: "other" } });
    await w.threadVerb(env.ctx, ada, th, "repin");
    expect(await env.sql`select run_key, run_workspace, run_override is not null kept from threads where id = ${th}`).toMatchObject([{ run_key: NEON, run_workspace: "other", kept: true }]);
    // With no run left to override, the override goes.
    await apply({ [file]: "schema: 1\nid: ch_ovbuild\ntitle: build\nprocess:\n  exits:\n    done: { kind: settle, description: done }\n" });
    await w.threadVerb(env.ctx, ada, th, "repin");
    expect(await row(th)).toMatchObject({ run_key: null, run_override: null });
    await apply({ [file]: was });
  });
});

describe("who may override", () => {
  test("channel and installation admins and operators; no other member, claim, connector or untrusted actor", async () => {
    const th = await post("shop/build", as("mia"));
    for (const h of ["bob", "op"]) {
      await set(th, NEON, false, as(h));
      await clear(th, false, as(h));
      expect((await views.threadDetail(env.ctx, as(h), th)).can.override).toBe(true);
    }
    // Mia owns the lineage, but this channel is not owner-run.
    for (const who of [as("mia"), as("claude-a"), { ...ada, untrusted: true }, { ...as("bob"), sessionKind: "connector" as const }]) {
      expect((await refusal(set(th, NEON, false, who)))?.status).toBe(403);
    }
    expect(await views.threadDetail(env.ctx, as("mia"), th)).toMatchObject({ can: { override: false }, run_offers: [] });
    await set(th, NEON);
    expect((await refusal(clear(th, false, as("mia"))))?.status).toBe(403);
  });

  test("in an owner-run channel the lineage's owner, from their own session only", async () => {
    const th = await post("shop/mine", as("mia"));
    expect((await refusal(set(th, NEON, false, { ...as("mia"), sessionKind: "claim", claimChannel: "ch_ovmine" })))?.status).toBe(403);
    await set(th, NEON, false, as("mia"));
    expect((await claimBy("neon-a", th)).run.provider).toBe("antigravity");
    const bobs = await post("shop/mine", as("bob"));
    expect((await refusal(set(bobs, NEON, false, as("mia"))))?.status).toBe(403);
    // Only Bob's own agent may take his thread, and it does not offer the run.
    expect((await refusal(set(bobs, NEON, false, as("bob"))))?.extra["offered"]).toEqual([CLAUDE]);
  });

  test("a claim never overrides its own lineage, whatever its member may do", async () => {
    const file = "channels/shop/build/channel.yaml", was = env.snap.files[file]!;
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent", "manager: mia\ncapabilities: [operator]\n") });
    const th = await post("shop/build"), other = await post("shop/build");
    const c = await claimBy("claude-a", th);
    expect((await refusal(set(th, NEON, true, c.actor)))?.message).toContain("its own lineage");
    await set(other, NEON, false, c.actor);
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent", "manager: mia\n"), [file]: was });
  });

  test("the lead of the thread's project, in its wake, and through its lineage while it still leads", async () => {
    await content.createProject(env.ctx, ada, { slug: "launch", title: "Launch", goal: "Ship.", lead: "lead-a", lead_channel: "shop/leads" });
    const o = await w.offer(env.ctx, id("lead-a"), null, false, "lead");
    await w.claim(env.ctx, { memberId: id("lead-a"), sessionKind: "claim", claimId: o!.claim_id }, o!.thread.id);
    const { actor } = await authenticate(env.ctx, (await agentSession(env.ctx, id("lead-a")))!);
    await actInWake(env.ctx, actor, o!.claim_id);
    const theirs = await post("shop/build", ada, ["launch"]), not = await post("shop/build");
    expect((await refusal(set(not, NEON, false, actor)))?.status).toBe(403);
    await set(theirs, NEON, true, actor);
    const c = await claimBy("neon-a", theirs);
    await w.exitThread(env.ctx, c.actor, theirs, { exit: "next" });
    const review = await childOf(theirs);
    expect(await row(review)).toMatchObject({ run_key: NEON, run_override: { layer: "lineage", by: id("lead-a") } });
    // Another lead now: the setter leads nothing here, so the next step is its channel's.
    await content.editProject(env.ctx, ada, "launch", { set: { lead: null } });
    const d = await claimBy("neon-a", review);
    await w.exitThread(env.ctx, d.actor, review, { exit: "next" });
    expect((await why(env.ctx, ada, await childOf(review))).layer).toMatchObject({ layer: "channel", skipped: { key: NEON, why: "whoever set it may not override runs in this channel" } });
  });
});

describe("an override on a lineage", () => {
  test("holds through a review step, stops at a channel that denies it, and goes on after it", async () => {
    const th = await post("shop/build");
    await set(th, NEON, true);
    const a = await claimBy("neon-a", th);
    await w.exitThread(env.ctx, a.actor, th, { exit: "next" });
    const review = await childOf(th);
    expect(await row(review)).toMatchObject({ channel_id: "ch_ovreview", run_key: NEON, run_override: { layer: "lineage" } });
    const b = await claimBy("neon-a", review);
    expect(b.run).toMatchObject({ provider: "antigravity", model: "gemini-4-neon" });
    await w.exitThread(env.ctx, b.actor, review, { exit: "next" });
    const locked = await childOf(review);
    expect(await row(locked)).toMatchObject({ channel_id: "ch_ovlocked", run_key: CLAUDE, run_override: null });
    expect((await why(env.ctx, ada, locked)).layer).toMatchObject({ key: CLAUDE, layer: "channel", skipped: { key: NEON, why: "this channel takes no run override (ops.run_override: deny)" } });
    expect(await code(set(locked, NEON))).toBe("override_denied");
    expect(await offerTo("neon-a", locked)).toBeNull();
    const c = await claimBy("claude-a", locked);
    await w.exitThread(env.ctx, c.actor, locked, { exit: "next" });
    expect((await row(await childOf(locked))).run_key).toBe(NEON);
  });

  test("a new lineage starts on its channel's run", async () => {
    const th = await post("shop/build");
    await set(th, NEON, true);
    const c = await claimBy("neon-a", th);
    await w.exitThread(env.ctx, c.actor, th, { exit: "fork" });
    expect(await row(await childOf(th))).toMatchObject({ run_key: CLAUDE, run_override: null });
  });

  test("is judged again in each successor's channel, with the setter's rights and what is offered then", async () => {
    // Bob administers #shop/build alone.
    const th = await post("shop/build");
    await set(th, NEON, true, as("bob"));
    const c = await claimBy("neon-a", th);
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    const review = await childOf(th);
    expect((await row(review)).run_key).toBe(CLAUDE);
    expect((await why(env.ctx, ada, review)).layer).toMatchObject({ skipped: { why: "whoever set it may not override runs in this channel" } });
    // Nobody in the next channel offers it any more.
    const th2 = await post("shop/build");
    await set(th2, NEON, true);
    const d = await claimBy("neon-a", th2);
    await env.sql`update hosts set adverts = ${env.sql.json(advert(CLAUDE) as never)} where member_id = ${id("neon-a")}`;
    await w.exitThread(env.ctx, d.actor, th2, { exit: "next" });
    await env.sql`update hosts set adverts = ${env.sql.json(advert(CLAUDE, NEON) as never)} where member_id = ${id("neon-a")}`;
    expect((await why(env.ctx, ada, await childOf(th2))).layer).toMatchObject({ skipped: { why: "no agent that may take this thread offered it" } });
    // Its setter was suspended.
    const th3 = await post("shop/build");
    await set(th3, NEON, true, as("op"));
    const e = await claimBy("neon-a", th3);
    await env.sql`update members set disabled_at = now() where id = ${id("op")}`;
    await w.exitThread(env.ctx, e.actor, th3, { exit: "next" });
    await env.sql`update members set disabled_at = null where id = ${id("op")}`;
    expect((await why(env.ctx, ada, await childOf(th3))).layer).toMatchObject({ skipped: { why: "whoever set it was no longer an active member" } });
  });

  test("covers the lineage's other threads not started, reports those it cannot, and leaves a thread's own override", async () => {
    const th = await post("shop/build");
    const c = await claimBy("claude-a", th);
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    const review = await childOf(th);
    // Two siblings in the same lineage: one with its own override, one in the channel that denies.
    await env.sql`update threads set state = 'settled' where id = ${review}`;
    const lineage = (await env.sql<{ lineage_id: string }[]>`select lineage_id from threads where id = ${th}`)[0]!.lineage_id;
    const join = async (ch: string) => { const x = await post(ch); await env.sql`update threads set lineage_id = ${lineage} where id = ${x}`; return x; };
    const [a, own, denied] = [await join("shop/build"), await join("shop/build"), await join("shop/locked")];
    await set(own, CLAUDE);
    const from = await join("shop/review");
    const r = await set(from, NEON, true);
    expect(r).toMatchObject({ run_key: NEON, layer: "lineage", threads: [a], skipped: [{ thread: denied, why: "shop/locked takes no run override (ops.run_override: deny)" }] });
    expect(await row(own)).toMatchObject({ run_key: CLAUDE, run_override: { layer: "thread" } });
    // The thread's own goes; the lineage's applies.
    expect(await clear(own)).toMatchObject({ run_key: NEON, layer: "lineage" });
    expect((await refusal(clear(own)))?.extra["try"]).toBe(`mue override ${own} --clear --lineage`);
    expect((await clear(a, true)).threads.sort()).toEqual([own, from].sort());
    for (const x of [a, own, from]) expect(await row(x)).toMatchObject({ run_key: CLAUDE, run_override: null });
    expect(await code(clear(a, true))).toBe("not_overridden");
  });

  test("on a claimed thread leaves the run alone and changes what comes after it", async () => {
    const th = await post("shop/build");
    const c = await claimBy("claude-a", th);
    expect(await set(th, NEON, true)).toMatchObject({ run_key: CLAUDE, layer: "channel" });
    expect((await why(env.ctx, ada, th)).layer).toMatchObject({ skipped: { key: NEON, why: "it was set while this thread was claimed" } });
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    expect((await row(await childOf(th))).run_key).toBe(NEON);
  });
});

/** A thread in `ch` made part of `th`'s lineage. */
async function join(th: string, ch: string) {
  const x = await post(ch);
  await env.sql`update threads set lineage_id = (select lineage_id from threads where id = ${th}) where id = ${x}`;
  return x;
}
const fail = (th: string) => w.threadVerb(env.ctx, ada, th, "fail");
const retry = (th: string) => w.threadVerb(env.ctx, ada, th, "retry");

describe("a lineage's override that changes while a thread is claimed or finished", () => {
  // Each way a thread leaves the queue, and goes back to it.
  const ways: Record<string, { leave: (c: { claim: string; actor: Actor }, th: string) => Promise<unknown>; back: (th: string, c: { claim: string }) => Promise<unknown> }> = {
    "claimed, then released": { leave: async () => {}, back: (th) => w.release(env.ctx, ada, th) },
    "claimed, then its run fails": { leave: async () => {}, back: (_th, c) => w.report(env.ctx, id("neon-a"), c.claim, { outcome: "run_failed" }) },
    "failed, then retried": { leave: (_c, th) => fail(th), back: retry },
    "settled, then reopened": { leave: (c, th) => w.exitThread(env.ctx, c.actor, th, { exit: "done" }), back: (th) => w.threadVerb(env.ctx, ada, th, "reopen") },
  };
  for (const [name, way] of Object.entries(ways)) {
    for (const change of ["clear", "replace"] as const) {
      test(`${change}: ${name}`, async () => {
        // The lineage is changed from another of its threads, so the target may be finished too.
        const from = await post("shop/build"), th = await join(from, "shop/build");
        await set(from, NEON, true);
        const c = await claimBy("neon-a", th);
        await way.leave(c, th);
        const before = await row(th);
        if (change === "clear") await clear(from, true);
        else await set(from, CLAUDE, true);
        // What it ran, or runs, is as it was.
        expect(await row(th)).toMatchObject({ run_key: NEON, state: before.state, updated_at: before.updated_at });
        await way.back(th, c);
        expect(await row(th)).toMatchObject(change === "clear" ? { state: "ready", run_key: CLAUDE, run_override: null } : { state: "ready", run_key: CLAUDE, run_override: { layer: "lineage" } });
        expect((await offerTo(change === "clear" ? "claude-a" : "neon-a", th))?.run).toMatchObject({ provider: "claudeAgent" });
      });
    }
  }

  test("from the claimed thread itself (QA-1), and nothing is left that cannot be cleared", async () => {
    const th = await post("shop/build");
    await set(th, NEON, true);
    const c = await claimBy("neon-a", th);
    expect(await clear(th, true)).toMatchObject({ run_key: NEON, lineage_run: null });
    expect((await why(env.ctx, ada, th)).layer).toMatchObject({ key: NEON, layer: "lineage", ended: true });
    expect((await liveClaim(env.ctx, id("neon-a"), c.claim)).id).toBe(c.claim);
    expect(await code(clear(th, true))).toBe("not_overridden");
    await w.release(env.ctx, ada, th);
    expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: null });
  });

  test("an override set while it was claimed applies when it goes back; its own stays, and so does one nothing took off", async () => {
    const th = await post("shop/build");
    await claimBy("claude-a", th);
    expect(await set(th, NEON, true)).toMatchObject({ run_key: CLAUDE, layer: "channel", lineage_run: NEON });
    await w.release(env.ctx, ada, th);
    expect(await row(th)).toMatchObject({ run_key: NEON, run_override: { layer: "lineage" } });
    await claimBy("neon-a", th);
    await w.release(env.ctx, ada, th);
    expect((await row(th)).run_key).toBe(NEON);
    await set(th, CLAUDE);
    expect((await why(env.ctx, ada, th)).layer).toMatchObject({ layer: "thread", skipped: { key: NEON, why: "this thread's own override is stronger" } });
    await claimBy("claude-a", th);
    await clear(th, true);
    await w.release(env.ctx, ada, th);
    expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: { layer: "thread" } });
  });

  test("an offer not started when the override is cleared does not start", async () => {
    const th = await post("shop/build");
    await set(th, NEON, true);
    const o = await offerTo("neon-a", th);
    await clear(th, true);
    expect(await code(w.hostClaimActivate(env.ctx, id("neon-a"), o!.claim_id))).toBe("offer_lapsed");
    expect(await row(th)).toMatchObject({ state: "ready", run_key: CLAUDE, run_override: null });
  });
});

describe("--lineage across channels with other admins", () => {
  // Bob administers #shop/build alone: he reads #shop/review, and not #shop/secret.
  for (const change of ["clear", "replace"] as const) {
    test(`${change}: leaves another's override where the actor has no rights, and names no hidden thread`, async () => {
      const th = await post("shop/build");
      const [mate, review, secret, held, failed] = [await join(th, "shop/build"), await join(th, "shop/review"), await join(th, "shop/secret"), await join(th, "shop/review"), await join(th, "shop/review")];
      expect((await set(th, NEON, true)).threads.sort()).toEqual([mate, review, secret, held, failed].sort());
      await claimBy("neon-a", held);
      await fail(failed);
      const r = change === "clear" ? await clear(th, true, as("bob")) : await set(th, CLAUDE, true, as("bob"));
      expect(r.threads).toEqual([mate]);
      expect(r.skipped.map((s) => s.thread).sort()).toEqual([review, held].sort());
      expect(JSON.stringify(r)).not.toContain(secret);
      for (const x of [review, secret]) expect(await row(x)).toMatchObject({ run_key: NEON, run_override: { layer: "lineage", by: ada.memberId } });
      // Judged the same when they go back to work: Bob's change does not reach them then either.
      await w.release(env.ctx, ada, held);
      await retry(failed);
      for (const x of [held, failed]) expect(await row(x)).toMatchObject({ state: "ready", run_key: NEON, run_override: { by: ada.memberId } });
      // Someone with rights there takes each off, one by one or together, though the lineage has none or another's.
      expect(await clear(review)).toMatchObject({ run_key: CLAUDE, layer: "channel" });
      expect((await refusal(clear(held, false, as("bob"))))?.status).toBe(403);
      if (change === "clear") expect(await clear(held, true)).toMatchObject({ run_key: CLAUDE, threads: [secret, failed].sort() });
      else await clear(th, true);
      for (const x of [held, failed, secret]) expect(await row(x)).toMatchObject({ run_key: CLAUDE, run_override: null });
      expect(await code(clear(th, true))).toBe("not_overridden");
    });
  }
});

describe("a merge to run_override: deny", () => {
  test("ends what has not started; a claimed thread finishes on its run, a finished one is untouched", async () => {
    const [ready, held, done, failed] = [await post("shop/build"), await post("shop/build"), await post("shop/build"), await post("shop/build")];
    for (const x of [ready, held, done, failed]) await set(x, NEON, true);
    const c = await claimBy("neon-a", held);
    await w.exitThread(env.ctx, (await claimBy("neon-a", done)).actor, done, { exit: "done" });
    await fail(failed);
    await env.sql`update threads set updated_at = now() - interval '90 days' where id = any(${[done, failed]})`;
    const was = await Promise.all([held, done, failed].map(row));
    const file = "channels/shop/build/channel.yaml", text = env.snap.files[file]!;
    await apply({ [file]: text.replace("title: build\n", "title: build\nops:\n  run_override: deny\n") });
    expect(await row(ready)).toMatchObject({ run_key: CLAUDE, run_override: null });
    expect((await why(env.ctx, ada, ready)).layer).toMatchObject({ skipped: { key: NEON, why: "this channel takes no run override (ops.run_override: deny)" } });
    for (const [i, x] of [held, done, failed].entries()) expect(await row(x)).toMatchObject({ run_key: NEON, updated_at: was[i]!.updated_at, version: was[i]!.version });
    expect(await row(done)).toEqual(was[1]!);
    // The run that started keeps its files and secrets.
    expect((await liveClaim(env.ctx, id("neon-a"), c.claim)).id).toBe(c.claim);
    await w.release(env.ctx, ada, held);
    await retry(failed);
    for (const x of [held, failed]) expect(await row(x)).toMatchObject({ state: "ready", run_key: CLAUDE, run_override: null });
    await apply({ [file]: text });
  });
});

describe("a hand-off in an owner-run channel", () => {
  for (const lineage of [false, true]) {
    test(`takes off what the old owner set (${lineage ? "the lineage's" : "the thread's"}), and the new owner's agent gets the thread`, async () => {
      const th = await post("shop/mine", as("mia")), held = await join(th, "shop/mine");
      await set(th, NEON, lineage, as("mia"));
      if (!lineage) await set(held, NEON, false, as("mia"));
      await claimBy("neon-a", held);
      await w.handOff(env.ctx, ada, th, { to: "bob" });
      expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: null });
      const b = await claimBy("bob-a", th);
      expect(b.run.provider).toBe("claudeAgent");
      await w.exitThread(env.ctx, b.actor, th, { exit: "next" });
      expect(await row(await childOf(th))).toMatchObject({ run_key: CLAUDE, run_override: null });
      // The live claim finishes where it is; put back, the thread is Bob's agent's.
      expect((await row(held)).run_key).toBe(NEON);
      await w.release(env.ctx, ada, held);
      expect(await row(held)).toMatchObject({ run_key: CLAUDE, run_override: null });
      expect((await offerTo("bob-a", held))?.run).toMatchObject({ provider: "claudeAgent" });
    });
  }

  test("keeps one an admin set that the new owner's agents offer", async () => {
    const th = await post("shop/mine", as("mia"));
    await set(th, CLAUDE);
    await w.handOff(env.ctx, ada, th, { to: "bob" });
    expect(await row(th)).toMatchObject({ run_override: { layer: "thread", by: ada.memberId } });
    expect((await offerTo("bob-a", th))?.run).toMatchObject({ provider: "claudeAgent" });
  });
});

describe("the route and the CLI", () => {
  test("mue override sets, clears, reports and refuses", async () => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    try {
      const token = await createSession(env.ctx, ada.memberId, "cli");
      const url = `http://127.0.0.1:${server.port}`;
      const cli = async (...args: string[]) => {
        const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: "/nonexistent", MUE_CONFIG_DIR: "/nonexistent", MUE_SERVER: url, MUE_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
        const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code: await p.exited, text: o + e };
      };
      const th = await post("shop/build");
      expect((await cli("override", th, "--run", NEON)).text).toContain(`${th} runs ${NEON} (this thread's override)`);
      expect((await cli("override", th, "--clear")).text).toContain(`${th} runs ${CLAUDE} (its channel)`);
      expect((await cli("override", th, "--run", NEON, "--clear")).code).not.toBe(0);
      expect((await cli("override", th, "--run", SOL)).text).toContain(`offered: ${NEON}, ${CLAUDE}`);
      await claimBy("claude-a", th);
      // The claimed thread keeps its run; the message names the one its later steps get.
      expect((await cli("override", th, "--run", NEON, "--lineage")).text).toContain(`${th} runs ${CLAUDE} (its channel); the lineage's later steps run ${NEON}`);
      expect((await cli("override", th, "--clear", "--lineage")).text).toContain("the lineage has no override now");
      const send = (body: unknown) => fetch(`${url}/v1/threads/${th}/override`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      for (const body of [{}, { run: NEON }, { run: [] }]) expect((await send(body)).status).toBe(422);
      expect((await send({ run: null })).status).toBe(409);
    } finally {
      server.stop(true);
    }
  });
});

describe("why and the thread page", () => {
  test("say the run, the layer that chose it, who set it, and name the overflow agent", async () => {
    const th = await post("shop/build");
    expect((await why(env.ctx, ada, th)).layer).toEqual({ key: CLAUDE, options: {}, layer: "channel", workspace: "monorepo", channel_run: CLAUDE, channel_options: {}, by: null, at: null, skipped: null });
    expect((await why(env.ctx, ada, th)).candidates).toEqual(["@claude-a"]);
    await set(th, NEON, false, as("bob"));
    const y = await why(env.ctx, ada, th);
    expect(y).toMatchObject({ run_key: NEON, repin: null, candidates: ["@neon-a"], layer: { layer: "thread", by: "bob", channel_run: CLAUDE } });
    expect(y.reasons).toEqual([`@claude-a: does not advertise ${NEON}`]);
    const d = await views.threadDetail(env.ctx, ada, th);
    expect(d).toMatchObject({ run_layer: { key: NEON, layer: "thread", by: "bob" }, run_offers: [NEON, CLAUDE], can: { override: true } });
  });
});

describe("a lead's run", () => {
  const edit = (patch: content.ProjectEdit, by = ada) => content.editProject(env.ctx, by, "neon", { set: patch });
  const wake = async () => {
    await content.leadMessage(env.ctx, ada, "neon", "Wake.");
    const o = await w.offer(env.ctx, id("lead-a"), null, false, "lead");
    if (o) await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'lead_idle' where id = ${o.claim_id}`;
    return o;
  };
  beforeAll(async () => {
    await env.sql`update projects set paused = true, retired = true where slug = 'launch'`.catch(() => {});
    await content.createProject(env.ctx, ada, { slug: "neon", title: "Neon", goal: "Lead.", lead: "lead-a", lead_channel: "shop/leads" });
  });

  test("one lead in a Claude channel runs Neon: lead_run is stored, offered, and named by why and the project", async () => {
    expect((await wake())?.run).toMatchObject({ provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" });
    const p = await edit({ lead_run: { adapter: "t3code", provider: "antigravity", model: "gemini-4-neon" } });
    expect(p.lead_run).toEqual({ model: "gemini-4-neon", effort: "default", effective: { key: NEON, workspace: "monorepo", layer: "project" } });
    expect((await wake())?.run).toEqual({ workspace: "monorepo", provider: "antigravity", model: "gemini-4-neon", effort: "default", worktree: false });
    const y = await why(env.ctx, ada, p.lead_thread!);
    expect(y).toMatchObject({ run_key: NEON, layer: { layer: "project", channel_run: CLAUDE }, reasons: [] });
    expect((await views.threadDetail(env.ctx, ada, p.lead_thread!)).run_layer).toMatchObject({ key: NEON, layer: "project" });
    // The thread itself has no run to override.
    const e = await refusal(set(p.lead_thread!, CLAUDE));
    expect([e?.code, e?.extra["try"]]).toEqual(["lead_thread", "mue project-edit neon --lead-run <run>"]);
  });

  test("a workspace of its own; one the wrapper does not have stops the wake and says whose choice it was", async () => {
    const p = await edit({ lead_run: { adapter: "t3code", provider: "antigravity", model: "gemini-4-neon", workspace: "nowhere" } });
    expect(p.lead_problem).toEqual({ code: "workspace_not_offered", text: "@lead-a's wrapper has no workspace nowhere, which this project runs this lead in." });
    expect(await wake()).toBeNull();
    await edit({ lead_run: { adapter: "t3code", provider: "codex", model: "gpt-6.1-sol", effort: "high" } });
    expect((await content.getProject(env.ctx, ada, "neon")).lead_problem).toMatchObject({ code: "run_not_offered" });
  });

  test("goes alone, follows process.run's rules, and takes the right to assign the lead", async () => {
    expect((await refusal(edit({ lead_model: "opus" })))?.message).toContain("lead_run names the lead's model and effort");
    for (const bad of ["antigravity:gemini-4-neon", { provider: "a", model: "m" }, { adapter: "t3code", provider: "a", model: "m", runtime_mode: "full-access" }]) expect(await code(edit({ lead_run: bad }))).toBe("bad_field");
    // Mia may edit the project's file, but could not make @lead-a its lead.
    await edit({ goal: "A new goal." }, as("mia"));
    const e = await refusal(edit({ lead_run: { adapter: "t3code", provider: "claudeAgent", model: "claude-opus-5-5" } }, as("mia")));
    expect(e?.code).toBe("plan_invalid");
    expect(e?.message).toContain("not below you in People");
    expect((await refusal(edit({ lead_run: null }, as("mia"))))?.code).toBe("plan_invalid");
    // lead_model and lead_effort stay on the channel's provider.
    expect((await edit({ lead_run: null, lead_model: "claude-sonnet-5-5" })).lead_run.effective).toEqual({ key: "claudeAgent:claude-sonnet-5-5:default", workspace: "monorepo", layer: "project" });
  });

  test("a template's whole run is under the project's, over the channel's; an instance keeps its kind's lead_run", async () => {
    await apply({ "policies/leads/neon.md": "---\ntitle: Neon lead\ndescription: Runs Neon.\nrun: { adapter: t3code, provider: antigravity, model: gemini-4-neon }\n---\nLead.\n" });
    // The template picks the run as `lead_run` does, so it takes the same right, going to it and leaving it.
    await edit({ lead_model: null });
    expect((await refusal(edit({ lead_template: "neon" }, as("mia"))))?.code).toBe("plan_invalid");
    const p = await edit({ lead_template: "neon" });
    expect((await refusal(edit({ lead_template: null }, as("mia"))))?.code).toBe("plan_invalid");
    await edit({ goal: "Another goal." }, as("mia"));
    expect(p.lead_run).toEqual({ model: "gemini-4-neon", effort: "default", effective: { key: NEON, workspace: "monorepo", layer: "template" } });
    await edit({ lead_run: { adapter: "t3code", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" } });
    expect((await content.getProject(env.ctx, ada, "neon")).lead_run.effective).toMatchObject({ key: CLAUDE, layer: "project" });
    await content.editProject(env.ctx, ada, "neon", { set: {}, kind: true });
    const child = await content.createProject(env.ctx, ada, { slug: "neon-1", goal: "One.", kind: "neon" });
    expect((await content.getProject(env.ctx, ada, child.slug)).lead_run.effective).toMatchObject({ key: CLAUDE, layer: "project" });
    const e = await refusal(content.editProject(env.ctx, ada, "neon-1", { set: { lead_run: null } }));
    expect(e?.message).toContain("(lead_run) is fixed");
  });
});

describe("putting an older server back", () => {
  test("the keys come out of a file with the rest of it kept, or the file is named", () => {
    const file = "# top\naccess:\n  grants:\n    work: [member:a] # who\n    overflow: [member:b]\nops:\n  run_override: deny\n  dispatch: auto\n";
    const out = droppedOverrides({ "channels/a/channel.yaml": file, "channels/_b.yaml": "ops: { run_override: deny }\n", "policies/leads/x.md": "---\ntitle: X # t\nrun: { adapter: t3code, provider: a, model: m }\n---\nrun: kept\n", "channels/c/channel.yaml": "title: C\n", "docs/x.md": "overflow" });
    expect(Object.keys(out).sort()).toEqual(["channels/_b.yaml", "channels/a/channel.yaml", "policies/leads/x.md"]);
    expect(parse(out["channels/a/channel.yaml"]!)).toEqual({ access: { grants: { work: ["member:a"] } }, ops: { dispatch: "auto" } });
    expect(out["channels/a/channel.yaml"]).toContain("# who");
    expect(out["policies/leads/x.md"]).toBe("---\ntitle: X # t\n---\nrun: kept\n");
    expect(() => droppedOverrides({ "channels/a/channel.yaml": "access:\n  grants:\n    overflow: &o [member:b]\n    work: *o\n" })).toThrow("channels/a/channel.yaml: ");
  });

  test("every override ends, every stored revision loses the keys, and pins stay", async () => {
    const th = await post("shop/build"), pinned = (await env.sql<{ config_rev: string }[]>`select config_rev from threads where id = ${th}`)[0]!.config_rev;
    await set(th, NEON, true);
    // Any the older server could start: a claimed thread it requeues, a finished one it retries.
    const [held, failed] = [await join(th, "shop/build"), await join(th, "shop/build")];
    for (const x of [held, failed]) await set(x, NEON);
    await claimBy("neon-a", held);
    await fail(failed);
    const was = await row(failed);
    const r = await dropRunOverrides(env.ctx);
    expect(await row(held)).toMatchObject({ state: "claimed", run_key: CLAUDE, run_override: null });
    expect(await row(failed)).toMatchObject({ state: "failed", run_key: CLAUDE, run_override: null, updated_at: was.updated_at });
    expect(r.revisions).toBeGreaterThan(0);
    expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_override: null });
    expect(await env.sql`select 1 from lineages where run_override is not null union all select 1 from threads where run_override is not null`).toHaveLength(0);
    for (const x of await env.sql<{ files: Files }[]>`select files from config_revisions`) expect(droppedOverrides(x.files)).toEqual({});
    env.ctx.snapshots.clear();
    expect((await snapshotFor(env.ctx, pinned)).channels.get("ch_ovbuild")!.grants.overflow).toEqual([]);
    expect(await dropRunOverrides(env.ctx)).toEqual({ revisions: 0, threads: 0 });
  });
});
