// Channel reroutes (ADR 0023): `mue reroute` sends one channel's work to other agents, on another run and prompt, until it
// is lifted; exits and schedules stay. Who may, what is refused, what moves and what finishes as it is, how it sits on
// configuration changes, what `why`, the pages and the claims say, and the rollback.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { ConfigError, compile, type Files } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { configOf } from "../src/domain/reroute.ts";
import { agentSession, authenticate, createSession } from "../src/server/auth.ts";
import { active, createDraft, dropReroutes, dropRunOverrides, mergeDraft, snapshotFor } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import * as email from "../src/server/email.ts";
import { buildApp } from "../src/server/http.ts";
import { actInWake } from "../src/server/leadlane.ts";
import { why } from "../src/server/ops.ts";
import { tx } from "../src/server/db.ts";
import { backToWork, overrideRun } from "../src/server/override.ts";
import { liftReroute, listReroutes, rerouteOptions, setReroute } from "../src/server/reroute.ts";
import { liveClaim } from "../src/server/secrets.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { startSesMock } from "./ses-mock.ts";

let env: TestEnv;
let ada: Actor;
const id = (h: string) => env.snap.byHandle.get(h)!;
const as = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof Problem ? e : Promise.reject(e)));
const code = async (p: Promise<unknown>) => (await refusal(p))?.code;

const CLAUDE = "claudeAgent:claude-opus-5-5:high", NEON = "antigravity:gemini-4-neon:default", SOL = "codex:gpt-6.1-sol:high";
const run = (key: string) => { const [provider, model, effort] = key.split(":") as [string, string, string]; return { adapter: "t3code", provider, model, effort }; };
const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high, runtime_mode: auto }\n";
const EXITS = "  exits:\n    done: { kind: settle, description: done }\n    next:\n      kind: settle\n      description: on\n      create:\n        - { id: next, channel: ../beside, title: \"Next: {{thread.title}}\" }\n    again:\n      kind: settle\n      description: again\n      create:\n        - { id: again, channel: ., title: \"Again: {{thread.title}}\" }\n    ask:\n      kind: wait\n      description: ask\n      ask: { pattern: question, to: owner }\n";
const channel = (name: string, o: { ops?: string; process?: string; access?: string; grants?: string; project?: string } = {}) =>
  `schema: 1\nid: ch_rr${name}\ntitle: ${name}\n${o.project ? `project: ${o.project}\n` : ""}${o.ops ? `ops:\n${o.ops}` : ""}process:\n${o.process ?? RUN + "  prompt: prompt.md\n  policy: [../policy.md]\n"}${EXITS}access:\n${o.access ?? ""}  grants:\n    read: [all]\n    post: [all]\n    reply: [all]\n${o.grants ?? "    work: [member:claude-a, member:bob]\n    overflow: [member:neon-a]\n    admin: [member:bob]\n"}`;
const member = (h: string, kind: string, more = "") => `id: mb_rr${h.replace(/-/g, "")}\nname: ${h}\nkind: ${kind}\nrole: member\nteams: [${kind === "agent" ? "agents" : "people"}]\n${kind === "agent" ? "steward: ada\n" : ""}${more}`;
const advert = (...keys: string[]) => ({ workspaces: ["monorepo"], capacity: 50, scripts: true, runtime_mode: "full-access", runs: keys.map((k) => { const r = run(k); return { provider: r.provider, model: r.model, ...(r.effort === "default" ? {} : { efforts: [r.effort] }) }; }) });
const BUILD = "channels/yard/build/channel.yaml";

async function apply(files: Record<string, string | null>, by = ada) {
  const d = await createDraft(env.ctx, by, files, "reroute test");
  await mergeDraft(env.ctx, by, d.id, d.version, d.diff_hash);
  env.snap = configOf(await active(env.ctx));
}
const post = async (ch: string) => (await w.postRoot(env.ctx, ada, ch, { title: `Work in ${ch}`, body: "Do it." })).id;
const row = async (th: string) => (await env.sql<{ run_key: string; run_workspace: string; state: string; resume_host_id: string | null; run_override: unknown }[]>`select * from threads where id = ${th}`)[0]!;
const childOf = async (th: string) => (await env.sql<{ id: string }[]>`select id from threads where parent_id = ${th} order by created_at desc limit 1`)[0]!.id;
const offerTo = (h: string, th: string | null = null) => w.offer(env.ctx, id(h), th);
async function claimBy(h: string, th: string) {
  const o = await offerTo(h, th);
  if (!o?.claim_token) throw new Error(`no offer of ${th} to ${h}`);
  const { actor } = await authenticate(env.ctx, o.claim_token);
  await w.claim(env.ctx, actor, th);
  return { actor, run: o.run as any, prompt: o.prompt, claim: o.claim_id };
}
const to = (ch: string, fields: Record<string, unknown>, by = ada, more: { reason?: string; until?: string; check?: boolean } = {}) => setReroute(env.ctx, by, ch, { fields, reason: "the weekly cap", ...more });
const lift = (ch: string, by = ada) => liftReroute(env.ctx, by, ch);
const events = (kind: string) => env.sql<{ channel_id: string; actor_id: string | null; payload: any }[]>`select channel_id, actor_id, payload from events where kind = ${kind} order by id`;

/** The lead of a project, in an admitted wake in #yard/leads. */
async function leadActor(slug: string): Promise<Actor> {
  await content.leadMessage(env.ctx, ada, slug, "Wake.");
  const o = await w.offer(env.ctx, id("lead-a"), null, false, "lead");
  await w.claim(env.ctx, { memberId: id("lead-a"), sessionKind: "claim", claimId: o!.claim_id }, o!.thread.id);
  const { actor } = await authenticate(env.ctx, (await agentSession(env.ctx, id("lead-a")))!);
  await actInWake(env.ctx, actor, o!.claim_id);
  return actor;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/members/bob.yaml": member("bob", "human"),
    "people/members/mia.yaml": member("mia", "human"),
    "people/members/claude-a.yaml": member("claude-a", "agent"),
    "people/members/neon-a.yaml": member("neon-a", "agent"),
    "people/members/sol-a.yaml": member("sol-a", "agent"),
    "people/members/lead-a.yaml": member("lead-a", "agent"),
    "channels/yard/channel.yaml": "schema: 1\nid: ch_rryard\ntitle: Yard\nops:\n  run_override: allow\n  reroute: lead\n",
    "channels/yard/policy.md": "POLICY: never push to main.\n",
    [BUILD]: channel("build", { ops: "  schedules:\n    - { id: daily, cron: \"0 9 * * *\", title: Daily }\n" }),
    "channels/yard/build/prompt.md": "Build the thing.\n",
    // Beside it: the same run, and never touched by #yard/build's reroute.
    "channels/yard/beside/channel.yaml": channel("beside"),
    "channels/yard/beside/prompt.md": "Check the thing.\n",
    "channels/yard/open/channel.yaml": channel("open", { ops: "  reroute: lead\n" }),
    "channels/yard/open/prompt.md": "Open.\n",
    "channels/yard/theirs/channel.yaml": channel("theirs", { ops: "  reroute: lead\n", project: "other" }),
    "channels/yard/theirs/prompt.md": "Theirs.\n",
    "channels/yard/locked/channel.yaml": channel("locked", { ops: "  run_override: deny\n  reroute: lead\n" }),
    "channels/yard/locked/prompt.md": "Locked.\n",
    "channels/yard/safe/channel.yaml": channel("safe", { ops: "  agents: [\"claude-*\"]\n", access: "  sensitive: true\n" }).replace("channel: ../beside", "channel: ."),
    "channels/yard/safe/prompt.md": "Safe.\n",
    "channels/yard/ci/channel.yaml": channel("ci", { process: "  script: run.sh\n  on_error: { channel: ../beside }\n" }),
    "channels/yard/ci/run.sh": "#!/bin/sh\ntrue\n",
    "channels/yard/people/channel.yaml": "schema: 1\nid: ch_rrpeople\ntitle: People\nprocess:\n  exits:\n    done: { kind: settle, description: done }\n",
    "channels/yard/hidden/channel.yaml": channel("hidden").replace("read: [all]", "read: [member:claude-a]"),
    "channels/yard/hidden/prompt.md": "Hidden.\n",
    "channels/yard/leads/channel.yaml": channel("leads", { process: RUN, ops: "  reroute: lead\n", grants: "    work: []\n" }),
  });
  const ad = { "claude-a": advert(CLAUDE), "neon-a": advert(CLAUDE, NEON), "sol-a": advert(SOL), "lead-a": advert(CLAUDE, NEON) };
  for (const [h, a] of Object.entries(ad)) await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id(h)}, ${env.sql.json(a as never)}, now())`;
});
afterAll(() => env.close());
beforeEach(async () => {
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
  await env.sql`update channel_slots set claim_id = null`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed', 'waiting', 'blocked')`;
  for (const r of await listReroutes(env.ctx, ada)) await lift(r.channel.path);
});

describe("one command moves one channel, one puts it back", () => {
  test("another agent, model and prompt; the exits and schedules stay, and the channel beside it does not move", async () => {
    const before = await post("yard/build"), beside = await post("yard/beside");
    const r = await to("yard/build", { run: run(SOL), agents: ["@sol-a"], prompt_add: "Sol: keep it short." });
    expect(r).toMatchObject({ channel: "yard/build", waiting: 1, running: 0, stuck: [], replaced: null, agents: [{ handle: "sol-a", offers: true, offline: null }] });
    expect(r.changes).toEqual([
      { field: "run", from: CLAUDE, to: SOL }, { field: "agents", from: "@claude-a", to: "@sol-a" }, { field: "prompt", from: "the channel's", to: "the channel's, after a note" },
    ]);
    const after = await post("yard/build");
    for (const th of [before, after]) {
      expect(await row(th)).toMatchObject({ run_key: SOL, run_workspace: "monorepo" });
      expect(await offerTo("claude-a", th)).toBeNull();
      const c = await claimBy("sol-a", th);
      // What it leaves out is the channel's: the workspace, the runtime_mode.
      expect(c.run).toEqual({ workspace: "monorepo", provider: "codex", model: "gpt-6.1-sol", effort: "high", worktree: false, runtime_mode: "auto" });
      expect(c.prompt).toContain("Sol: keep it short.\n\nBuild the thing.\n\n\nPOLICY: never push to main.");
      expect(c.prompt).toContain("mue exit again");
      // Its secrets and files go through the same policy as its offer.
      expect((await liveClaim(env.ctx, id("sol-a"), c.claim)).id).toBe(c.claim);
    }
    const now = (await active(env.ctx)).channels.get("ch_rrbuild")!, was = env.snap.channels.get("ch_rrbuild")!;
    expect([now.process.exits, now.ops.schedules, now.grants, now.secretNames]).toEqual([was.process.exits, was.ops.schedules, was.grants, was.secretNames]);
    expect(await row(beside)).toMatchObject({ run_key: CLAUDE });
    expect((await claimBy("claude-a", beside)).prompt).not.toContain("Sol: keep it short.");

    const waiting = await post("yard/build");
    await lift("yard/build");
    expect(await row(waiting)).toMatchObject({ run_key: CLAUDE });
    expect(await offerTo("sol-a", waiting)).toBeNull();
    const back = await claimBy("claude-a", waiting);
    expect([back.run.model, back.prompt.includes("Sol: keep it short.")]).toEqual(["claude-opus-5-5", false]);
    expect((await events("reroute.set")).at(-1)).toMatchObject({ channel_id: "ch_rrbuild", actor_id: ada.memberId, payload: { fields: ["run", "agents", "prompt_add"] } });
    expect((await events("reroute.lifted")).at(-1)).toMatchObject({ channel_id: "ch_rrbuild", actor_id: ada.memberId, payload: { why: "lifted" } });
    // Nothing is left to read: the active revision is the configured one itself.
    expect((await active(env.ctx)).reroutes).toBeUndefined();
  });

  test("a thread pinned to an older revision moves too, and a step created from one", async () => {
    const old = await post("yard/build");
    await apply({ "channels/yard/build/prompt.md": "Build the thing, newly.\n" });
    await to("yard/build", { run: run(NEON), prompt: "Only this.", agents: ["neon-a"] });
    const c = await claimBy("neon-a", old);
    expect(c.run.model).toBe("gemini-4-neon");
    expect(c.prompt).toContain("Only this.\n\nPOLICY: never push to main.");
    expect(c.prompt).not.toContain("Build the thing");
    // Its successors: the same channel's is rerouted, the next channel's is not.
    await w.exitThread(env.ctx, c.actor, old, { exit: "again" });
    const again = await childOf(old);
    expect(await row(again)).toMatchObject({ run_key: NEON });
    const d = await claimBy("neon-a", again);
    await w.exitThread(env.ctx, d.actor, again, { exit: "next" });
    expect(await row(await childOf(again))).toMatchObject({ run_key: CLAUDE });
  });

  test("a run under way finishes as it is, whichever way the channel moves; its next one follows the channel", async () => {
    const th = await post("yard/build"), c = await claimBy("claude-a", th);
    expect(await to("yard/build", { run: run(SOL), agents: ["sol-a"] })).toMatchObject({ waiting: 0, running: 1 });
    expect(await row(th)).toMatchObject({ state: "claimed", run_key: CLAUDE });
    expect((await liveClaim(env.ctx, id("claude-a"), c.claim)).id).toBe(c.claim);
    expect((await why(env.ctx, ada, th))).toMatchObject({ layer: { key: CLAUDE, layer: "channel" }, reroute: null });
    // It asks and is answered: its next run is the reroute's, and nothing pins it to the agent it left.
    await w.exitThread(env.ctx, c.actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
    expect(await row(th)).toMatchObject({ state: "waiting", run_key: SOL });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "This.");
    expect(await row(th)).toMatchObject({ state: "ready", run_key: SOL, resume_host_id: null });
    const s = await claimBy("sol-a", th);
    await lift("yard/build");
    expect(await row(th)).toMatchObject({ state: "claimed", run_key: SOL });
    expect((await liveClaim(env.ctx, id("sol-a"), s.claim)).id).toBe(s.claim);
    expect((await why(env.ctx, ada, th))).toMatchObject({ layer: { key: SOL, layer: "reroute", by: "ada", channel_run: CLAUDE }, reroute: { reason: "the weekly cap" } });
    await w.release(env.ctx, ada, th);
    expect(await row(th)).toMatchObject({ state: "ready", run_key: CLAUDE });
  });

  test("a limited thread is not held for the agent the channel was taken from", async () => {
    const th = await post("yard/build"), c = await claimBy("claude-a", th);
    await to("yard/build", { agents: ["neon-a"] });
    await w.report(env.ctx, id("claude-a"), c.claim, { outcome: "limit_hold", until: new Date(Date.now() + 30 * 60_000).toISOString() });
    expect(await row(th)).toMatchObject({ state: "ready", resume_host_id: null });
    expect((await claimBy("neon-a", th)).run.model).toBe("claude-opus-5-5");
    await env.sql`delete from provider_holds`;
    // One held for it already is let go by the reroute.
    const other = await post("yard/beside"), d = await claimBy("claude-a", other);
    await w.report(env.ctx, id("claude-a"), d.claim, { outcome: "limit_hold", until: new Date(Date.now() + 30 * 60_000).toISOString() });
    expect((await row(other)).resume_host_id).toBe(id("claude-a"));
    await to("yard/beside", { agents: ["neon-a"] });
    expect((await row(other)).resume_host_id).toBeNull();
    await env.sql`delete from provider_holds`;
  });

  test("an offer not taken up yet has not started: it lapses", async () => {
    const th = await post("yard/build"), o = await offerTo("claude-a", th);
    await to("yard/build", { prompt_add: "New note." });
    expect(await code(w.hostClaimActivate(env.ctx, id("claude-a"), o!.claim_id))).toBe("offer_lapsed");
    expect((await claimBy("claude-a", th)).prompt).toContain("New note.");
  });

  test("the people in work keep it, and overflow is still an override's", async () => {
    await to("yard/build", { agents: ["neon-a"] });
    const ch = (await views.channelThreads(env.ctx, ada, "yard/build", {})).channel;
    expect(ch.workers.map((m) => m.handle).sort()).toEqual(["bob", "neon-a"]);
    const th = await post("yard/build");
    await w.claim(env.ctx, as("bob"), th);
    await w.release(env.ctx, as("bob"), th);
    expect((await claimBy("neon-a", th)).run.model).toBe("claude-opus-5-5");
  });
});

describe("the other fields, and the order of the layers", () => {
  test("workspace, worktree, runtime_mode and runs_on; max_concurrent caps the channel and lets go again", async () => {
    const wide = { ...advert(CLAUDE), workspaces: ["monorepo", "other"] };
    await env.sql`update hosts set adverts = ${env.sql.json(wide as never)} where member_id = ${id("claude-a")}`;
    const [one, two] = [await post("yard/build"), await post("yard/build")];
    await to("yard/build", { workspace: "other", worktree: true, runtime_mode: "approval-required", max_concurrent: 1 });
    expect(await row(one)).toMatchObject({ run_key: CLAUDE, run_workspace: "other" });
    expect((await claimBy("claude-a", one)).run).toMatchObject({ workspace: "other", worktree: true, runtime_mode: "approval-required" });
    expect(await offerTo("claude-a", two)).toBeNull();
    // A merge of anything else keeps the cap, and the reroute.
    await apply({ "channels/yard/beside/prompt.md": "Check it.\n" });
    expect(await offerTo("claude-a", two)).toBeNull();
    await lift("yard/build");
    expect((await claimBy("claude-a", two)).run).toMatchObject({ workspace: "monorepo", worktree: false, runtime_mode: "auto" });
    // Its lineage's owner has no agent that works here.
    await to("yard/build", { runs_on: "owner" });
    expect(await offerTo("claude-a", await post("yard/build"))).toBeNull();
    await env.sql`update hosts set adverts = ${env.sql.json(advert(CLAUDE) as never)} where member_id = ${id("claude-a")}`;
  });

  test("a wrapper's runtime_mode ceiling is judged on the reroute's", async () => {
    const low = { ...advert(CLAUDE), runtime_mode: "auto" };
    await env.sql`update hosts set adverts = ${env.sql.json(low as never)} where member_id = ${id("claude-a")}`;
    expect(await code(to("yard/build", { runtime_mode: "full-access" }))).toBe("run_not_offered");
    await to("yard/build", { runtime_mode: "full-access", agents: ["claude-a", "neon-a"] });
    const th = await post("yard/build");
    expect(await offerTo("claude-a", th)).toBeNull();
    expect((await why(env.ctx, ada, th)).reasons.join()).toContain("caps runtime_mode at auto");
    expect((await claimBy("neon-a", th)).run.runtime_mode).toBe("full-access");
    await env.sql`update hosts set adverts = ${env.sql.json(advert(CLAUDE) as never)} where member_id = ${id("claude-a")}`;
  });

  test("a thread's own override and its lineage's are stronger; one that nobody can run is named", async () => {
    const own = await post("yard/build"), lineage = await post("yard/build"), plain = await post("yard/build");
    await overrideRun(env.ctx, ada, own, { run: run(NEON) });
    await overrideRun(env.ctx, ada, lineage, { run: run(NEON), lineage: true });
    const r = await to("yard/build", { run: run(SOL), agents: ["sol-a"] });
    // Neon-a is in overflow, which an override still reaches.
    expect([(await row(own)).run_key, (await row(lineage)).run_key, (await row(plain)).run_key, r.stuck]).toEqual([NEON, NEON, SOL, []]);
    expect((await why(env.ctx, ada, own)).layer).toMatchObject({ layer: "thread", channel_run: CLAUDE });
    await overrideRun(env.ctx, ada, own, { run: null });
    expect((await row(own)).run_key).toBe(SOL);
    expect((await why(env.ctx, ada, own)).layer).toMatchObject({ key: SOL, layer: "reroute", by: "ada" });
    await w.runThread(env.ctx, ada, plain, { for: "claude-a", mode: "next" });
    const again = await to("yard/build", { run: run(SOL), agents: ["sol-a"], max_concurrent: 3 });
    expect(again.stuck).toEqual([{ thread: plain, why: `staged for @claude-a, which does not offer ${SOL} there` }]);
  });

  test("a lead with no run of its own follows its channel's reroute, with its own agent; one with a run does not", async () => {
    await content.createProject(env.ctx, ada, { slug: "follows", title: "Follows", goal: "Go.", lead: "lead-a", lead_channel: "yard/leads" });
    const wake = async () => {
      await content.leadMessage(env.ctx, ada, "follows", "Wake.");
      const o = await w.offer(env.ctx, id("lead-a"), null, false, "lead");
      await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'lead_idle' where id = ${o!.claim_id}`;
      return o!;
    };
    expect((await wake()).run).toMatchObject({ model: "claude-opus-5-5" });
    // Nobody works the channel: the lead is who the run is for, and its wrapper is the one asked.
    expect(await rerouteOptions(env.ctx, ada, "yard/leads")).toMatchObject({ leads: [{ handle: "lead-a", project: "follows", offline: false, runs: [NEON, CLAUDE], wrappers: [{ workspaces: ["monorepo"] }] }] });
    const lead = { handle: "lead-a", project: "follows", offers: true, offline: null, why: null };
    expect(await to("yard/leads", { run: run(NEON) }, ada, { check: true })).toMatchObject({ agents: [], leads: [lead] });
    expect(await to("yard/leads", { run: run(NEON) })).toMatchObject({ agents: [], leads: [lead] });
    const o = await wake();
    expect(o.run).toMatchObject({ provider: "antigravity", model: "gemini-4-neon", runtime_mode: "auto" });
    const d = await views.threadDetail(env.ctx, ada, o.thread.id);
    expect(d).toMatchObject({ run_layer: { key: NEON, layer: "reroute", by: "ada", channel_run: CLAUDE }, claims: [{ reroute: { by: "ada", fields: ["run"] } }, { reroute: null }] });
    await content.editProject(env.ctx, ada, "follows", { set: { lead_run: run(CLAUDE) } });
    expect((await wake()).run).toMatchObject({ model: "claude-opus-5-5" });
    // One with a run of its own does not follow the run, so nobody is left for it; the workspace moves every lead.
    expect((await refusal(to("yard/leads", { run: run(NEON) })))?.message).toContain("no lead there follows its run");
    expect((await refusal(to("yard/leads", { workspace: "nowhere" })))?.message).toContain("no lead in yard/leads offers");
    await content.editProject(env.ctx, ada, "follows", { set: { lead_run: null } });
  });

  test("a run a channel's lead does not offer is refused, or names the lead it would stop when another agent takes it", async () => {
    await content.createProject(env.ctx, ada, { slug: "stops", title: "Stops", goal: "Go.", lead: "lead-a", lead_channel: "yard/leads" });
    for (const check of [true, false]) {
      const e = await refusal(to("yard/leads", { run: run(SOL) }, ada, { check }));
      expect([e?.code, e?.message]).toEqual(["run_not_offered", expect.stringContaining(`no lead in yard/leads offers ${SOL} in workspace monorepo; offered there: @lead-a: ${NEON}, ${CLAUDE}`)]);
      const r = await to("yard/leads", { run: run(SOL), agents: ["sol-a"] }, ada, { check });
      expect(r.agents).toMatchObject([{ handle: "sol-a", offers: true }]);
      expect(r.leads.find((l) => l.project === "stops")).toEqual({ handle: "lead-a", project: "stops", offers: false, offline: null, why: "@lead-a's wrapper does not offer codex gpt-6.1-sol (high), which #yard/leads runs this lead with." });
    }
    // Only a wrapper that takes leads' wakes counts.
    await env.sql`update hosts set leads = false where member_id = ${id("lead-a")}`;
    expect(await code(to("yard/leads", { run: run(NEON) }))).toBe("run_not_offered");
    await env.sql`update hosts set leads = true where member_id = ${id("lead-a")}`;
  });

  test("runs_on: owner names the threads whose owner has none of the agents", async () => {
    const th = await post("yard/build");
    expect((await to("yard/build", { runs_on: "owner" }, ada, { check: true })).stuck).toEqual([{ thread: th, why: `runs_on: owner, and none of @ada's agents here offers ${CLAUDE}` }]);
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent", "manager: ada\n") });
    expect((await to("yard/build", { runs_on: "owner" })).stuck).toEqual([]);
    expect((await claimBy("claude-a", th)).run.model).toBe("claude-opus-5-5");
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent") });
  });

  test("a script channel changes its agents and its cap, and nothing else", async () => {
    for (const f of [{ run: run(SOL) }, { prompt: "x" }, { prompt_add: "x" }, { workspace: "monorepo" }, { runs_on: "owner" }]) expect(await code(to("yard/ci", f))).toBe("script_channel");
    const th = await post("yard/ci");
    await to("yard/ci", { agents: ["sol-a"], max_concurrent: 2 });
    expect(await offerTo("claude-a", th)).toBeNull();
    expect((await offerTo("sol-a", th))?.run).toMatchObject({ runner: "script" });
    const d = await views.threadDetail(env.ctx, ada, th);
    expect(d).toMatchObject({ run_layer: null, reroute: { changes: [{ field: "agents" }, { field: "max_concurrent", from: "no limit", to: "2" }] } });
  });

  test("a long prompt's policies are still shown under a note, and a replacement keeps to the budget", async () => {
    await to("yard/build", { prompt: "P".repeat(4090), agents: ["claude-a", "neon-a"] });
    expect((await claimBy("claude-a", await post("yard/build"))).prompt).toContain("POLICY: never push to main.");
    expect((await refusal(to("yard/build", { prompt: "P".repeat(4097) })))?.message).toContain("over 4096 bytes");
    expect((await refusal(to("yard/build", { prompt_add: "P".repeat(2049) })))?.message).toContain("at most 2048 bytes");
  });
});

describe("one active reroute per channel", () => {
  test("a new one takes its place and says so; check changes nothing", async () => {
    const th = await post("yard/build");
    await to("yard/build", { run: run(NEON), agents: ["neon-a"] }, as("bob"), { reason: "first" });
    const checked = await to("yard/build", { run: run(SOL), agents: ["sol-a"] }, ada, { check: true, reason: "" });
    expect(checked).toMatchObject({ id: null, checked: true, waiting: 1, replaced: { by: "bob", reason: "first" }, changes: [{ field: "run", from: CLAUDE, to: SOL }, { field: "agents" }] });
    expect(await row(th)).toMatchObject({ run_key: NEON });
    const second = await to("yard/build", { prompt_add: "Second." });
    expect(second.replaced).toMatchObject({ by: "bob", reason: "first" });
    // The new one stands alone: what it leaves out is the channel's again, not the first one's.
    expect(await row(th)).toMatchObject({ run_key: CLAUDE });
    expect((await listReroutes(env.ctx, ada)).map((r) => [r.id, r.channel.path])).toEqual([[second.id!, "yard/build"]]);
    expect(await env.sql`select lifted_why from channel_reroutes where reason = 'first'`).toEqual([{ lifted_why: "replaced" }] as never);
  });

  test("--until lifts it when the time is up", async () => {
    const th = await post("yard/build");
    await to("yard/build", { run: run(NEON), agents: ["neon-a"] }, ada, { until: new Date(Date.now() + 3_600_000).toISOString() });
    await w.sweep(env.ctx);
    expect(await row(th)).toMatchObject({ run_key: NEON });
    await env.sql`update channel_reroutes set until = now() - interval '1 second' where lifted_at is null`;
    await w.sweep(env.ctx);
    expect(await row(th)).toMatchObject({ run_key: CLAUDE });
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
    expect((await events("reroute.lifted")).at(-1)).toMatchObject({ actor_id: null, payload: { why: "expired" } });
    for (const until of ["2020-01-01T00:00:00Z", "soon"]) expect(await code(to("yard/build", { prompt_add: "x" }, ada, { until }))).toBe("bad_field");
  });

  test("sets and lifts at the same time leave one, and threads made meanwhile are on it", async () => {
    const made = await Promise.all([
      ...[NEON, SOL].map((k) => to("yard/build", { run: run(k), agents: [k === NEON ? "neon-a" : "sol-a"] })),
      ...Array.from({ length: 6 }, () => post("yard/build")),
    ]);
    const [on] = await listReroutes(env.ctx, ada);
    const key = on!.changes.find((c) => c.field === "run")!.to;
    for (const th of made.slice(2) as string[]) expect((await row(th)).run_key).toBe(key);
    expect(await env.sql`select count(*)::int n from channel_reroutes where lifted_at is null`).toEqual([{ n: 1 }] as never);
  });
});

describe("a run that ends while a reroute is set or lifted", () => {
  const waits = async (query: string) => (await env.sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike ${query}`).length > 0;
  async function until(what: () => Promise<boolean>) {
    for (let i = 0; i < 300; i++) {
      if (await what()) return;
      await Bun.sleep(5);
    }
    throw new Error("nothing waited");
  }
  /** `ends` with its transaction complete but for the commit (or held once it has written the thread), `moves` started then, and both done. */
  async function during(th: string, ends: () => Promise<unknown>, moves: () => Promise<unknown>, held: "commit" | "write" = "commit") {
    await env.sql.unsafe(`create or replace function hold_commit() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(33901); return null; end $$;
      create constraint trigger hold_commit after update on threads deferrable initially ${held === "commit" ? "deferred" : "immediate"} for each row when (new.id = '${th}') execute function hold_commit()`);
    const gate = await env.sql.reserve();
    try {
      await gate`select pg_advisory_lock(33901)`;
      const ending = ends();
      await until(async () => (await env.sql`select 1 from pg_locks where locktype = 'advisory' and objid = 33901 and not granted`).length > 0);
      let moved = false;
      const moving = moves().finally(() => (moved = true));
      // Behind the configuration the end reads under the guard; without the guard, behind the thread.
      await until(async () => moved || (await waits("%from config_active for update%")) || waits("%from threads th left join hosts%"));
      await gate`select pg_advisory_unlock(33901)`;
      await Promise.all([ending, moving]);
    } finally {
      await gate`select pg_advisory_unlock_all()`;
      gate.release();
      await env.sql`drop trigger hold_commit on threads`;
      await env.sql`delete from provider_holds`;
    }
  }
  const set = () => to("yard/build", { run: run(SOL), agents: ["sol-a"] });
  const ended = (h: string, claim: string, outcome: string) => () => w.report(env.ctx, id(h), claim, { outcome });

  for (const outcome of ["host_terminating", "limit_hold"]) {
    test(`set: the thread moves with the channel (${outcome})`, async () => {
      const th = await post("yard/build"), c = await claimBy("claude-a", th);
      await during(th, ended("claude-a", c.claim, outcome), set);
      expect(await row(th)).toMatchObject({ state: "ready", run_key: SOL, resume_host_id: null });
      expect((await claimBy("sol-a", th)).run.model).toBe("gpt-6.1-sol");
    });

    test(`lifted: it is the channel's again (${outcome})`, async () => {
      await set();
      const th = await post("yard/build"), c = await claimBy("sol-a", th);
      await during(th, ended("sol-a", c.claim, outcome), () => lift("yard/build"));
      expect(await row(th)).toMatchObject({ state: "ready", run_key: CLAUDE, resume_host_id: null });
      expect((await claimBy("claude-a", th)).run.model).toBe("claude-opus-5-5");
    });
  }

  test("set and lifted, by the sweeper's lapsed offer and lost run", async () => {
    const was = env.snap.files[BUILD]!;
    await apply({ [BUILD]: was.replace("ops:\n", "ops:\n  on_lost: requeue\n") });
    const lapsed = await post("yard/build"), o = await offerTo("claude-a", lapsed);
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o!.claim_id}`;
    await during(lapsed, () => w.sweep(env.ctx), set);
    expect(await row(lapsed)).toMatchObject({ state: "ready", run_key: SOL });
    const c = await claimBy("sol-a", lapsed);
    await env.sql`update claims set status = 'stale', lease_until = now() - interval '1 day' where id = ${c.claim}`;
    await during(lapsed, () => w.sweep(env.ctx), () => lift("yard/build"));
    expect(await row(lapsed)).toMatchObject({ state: "ready", run_key: CLAUDE });
    expect(await offerTo("claude-a", lapsed)).not.toBeNull();
    await apply({ [BUILD]: was });
  });

  test("an agent-only reroute lifted before the limit is reported leaves no pin to the agent that is gone", async () => {
    await env.sql`update hosts set adverts = ${env.sql.json(advert(SOL, CLAUDE) as never)} where member_id = ${id("sol-a")}`;
    for (const h of ["sol-a", "neon-a"]) {
      await to("yard/build", { agents: [h] });
      const th = await post("yard/build"), c = await claimBy(h, th);
      await lift("yard/build");
      await w.report(env.ctx, id(h), c.claim, { outcome: "limit_hold" });
      expect(await row(th)).toMatchObject({ state: "ready", resume_host_id: null });
      expect(await offerTo("claude-a", th)).not.toBeNull();
      await env.sql`delete from provider_holds`;
    }
    await env.sql`update hosts set adverts = ${env.sql.json(advert(SOL) as never)} where member_id = ${id("sol-a")}`;
  });

  // Held at its write, it holds the thread and then wants the configuration the reroute holds: a deadlock, retried.
  for (const [ends, held] of [["comes due", "commit"], ["is replied to", "commit"], ["comes due", "write"], ["is replied to", "write"]] as const) {
    test(`an email follow-up that ${ends} leaves no pin to the agent an agents-only reroute replaced (held at its ${held})`, async () => {
      const was = env.snap.files[BUILD]!, mock = startSesMock(), desk = "rrdesk@in.mue.example", mid = `rr-${ends.replaceAll(" ", "-")}-${held}`;
      env.ctx.emailOptions = mock.providerOptions();
      await apply({
        "ops/email.yaml": `${mock.emailYaml()}limits: { per_address_minute: 1000000, per_sender_hour: 1000000 }\n`,
        "ops/email/mue.example.yaml": "routes:\n  - address: rrdesk\n    channel: yard/build\n    display_name: Yard\n",
        [BUILD]: was.replace("    admin: [member:bob]\n", "    admin: [member:bob]\n    send: [member:bob]\n"),
      });
      const receive = async (messageId: string, more = "") => (await email.snsPost(env.ctx, mock.deliver(
        `From: <sam@customer.example>\r\nTo: ${desk}\r\nSubject: Order\r\nMessage-ID: <${messageId}@customer.example>\r\n${more}\r\nHello.\r\n`, { recipients: [desk] }).body)).thread!;
      try {
        // claude-a ran it last; it waits on a sent mail's follow-up, with no pin.
        const th = await receive(mid), c = await claimBy("claude-a", th);
        await w.report(env.ctx, id("claude-a"), c.claim, { outcome: "host_terminating" });
        const d = await email.createDraft(env.ctx, as("bob"), th, { body: "A photo, please?" });
        await email.sendDraft(env.ctx, as("bob"), d.id, { revision: d.revision, follow_up: "3d" });
        await email.sendSoon(env.ctx);
        await env.sql`update threads set resume_host_id = null, affinity_until = null where id = ${th}`;
        expect((await row(th)).state).toBe("waiting");
        if (ends === "comes due") await env.sql`update email_outbound set follow_up_at = now() - interval '1 minute' where id = ${d.id}`;
        const [out] = await env.sql<{ h: string }[]>`select message_id_header h from email_messages where thread_id = ${th} and direction = 'out'`;
        const release = () => (ends === "comes due" ? email.followUpsDue(env.ctx) : receive(`${mid}-re`, `In-Reply-To: <${out!.h}>\r\n`));
        await during(th, release, () => to("yard/build", { agents: ["neon-a"] }), held);
        const now = await row(th);
        expect([now.state, now.run_key, now.resume_host_id]).toEqual(["ready", CLAUDE, null]);
        expect(await offerTo("neon-a", th)).not.toBeNull();
      } finally {
        await lift("yard/build").catch(() => null);
        await apply({ "ops/email.yaml": null, "ops/email/mue.example.yaml": null, [BUILD]: was });
        await mock.stop();
      }
    });
  }

  test("thread then configuration, against a set's configuration then thread: the deadlock is retried, not shown", async () => {
    const th = await post("yard/build");
    let setting: Promise<unknown> | undefined, tries = 0;
    await tx(env.sql, async (t) => {
      tries++;
      const cur = await w.getThread(t, th, true);
      if (!setting) {
        setting = set().then(() => null, (e) => e);
        // It holds the configuration and waits for this thread; what follows waits for the configuration.
        await until(() => waits("%from threads th left join hosts%"));
      }
      await backToWork(env.ctx, t, cur);
    });
    expect(await setting).toBeNull();
    expect(tries).toBeLessThanOrEqual(2);
    expect(await row(th)).toMatchObject({ run_key: SOL });
    expect(await offerTo("sol-a", th)).not.toBeNull();
  });
});

describe("what is refused", () => {
  test("a run no chosen agent offers there, with what is offered and who is offline", async () => {
    await env.sql`update hosts set last_seen_at = now() - interval '1 hour' where member_id = ${id("neon-a")}`;
    const e = await refusal(to("yard/build", { run: run(SOL), agents: ["neon-a", "claude-a"] }));
    expect(e?.code).toBe("run_not_offered");
    expect(e?.message).toContain(`offers ${SOL} in workspace monorepo; offered there: @claude-a: ${CLAUDE}; @neon-a (offline): ${NEON}, ${CLAUDE}`);
    expect(await code(to("yard/build", { workspace: "nowhere" }))).toBe("run_not_offered");
    // An offline machine comes back, so it counts, and the answer says so.
    expect((await to("yard/build", { run: run(NEON), agents: ["neon-a"] })).agents).toEqual([{ handle: "neon-a", offers: true, offline: "offline" }]);
    await env.sql`update hosts set last_seen_at = now() where member_id = ${id("neon-a")}`;
  });

  test("a channel that denies overrides, has no agent run, or is not seen; an agent it does not admit or that cannot read it", async () => {
    expect(await code(to("yard/locked", { prompt_add: "x" }))).toBe("override_denied");
    expect(await code(to("yard/people", { agents: ["sol-a"] }))).toBe("nothing_to_run");
    expect(await code(to("yard/nope", { agents: ["sol-a"] }))).toBe("not_found");
    expect(await code(to("yard/hidden", { agents: ["claude-a"] }, as("mia")))).toBe("not_found");
    expect((await refusal(to("yard/safe", { agents: ["sol-a"] })))?.message).toContain("is not on yard/safe's allow-list");
    expect((await refusal(to("yard/hidden", { agents: ["sol-a"] })))?.message).toContain("@sol-a cannot read yard/hidden");
    expect(await code(to("yard/build", { agents: ["bob"] }))).toBe("bad_agent");
    expect(await code(lift("yard/build"))).toBe("not_rerouted");
  });

  test("a field that is not one, none at all, or one that changes nothing", async () => {
    for (const f of [{ exits: {} }, { schedules: [] }, { secrets: [] }, { policy: [] }, { script: "x" }, { max_loops: 3 }, { agents: "sol-a" }, { run: SOL }]) expect(await code(to("yard/build", f))).toBe("bad_reroute");
    expect(await code(to("yard/build", {}))).toBe("missing_field");
    expect(await code(to("yard/build", { run: run(CLAUDE) }))).toBe("nothing_changes");
    expect(await code(to("yard/build", { prompt: "a", prompt_add: "b" }))).toBe("bad_field");
    for (const n of [0, 1.5, -1]) expect(await code(to("yard/build", { max_concurrent: n }))).toBe("bad_field");
    expect(await code(to("yard/build", { agents: [] }))).toBe("bad_field");
    expect(await code(to("yard/build", { runtime_mode: "yolo" }))).toBe("bad_run");
    expect(await code(to("yard/build", { run: { adapter: "devin", model: "m" } }))).toBe("bad_run");
    expect(await code(to("yard/build", { run: { ...run(CLAUDE), options: { fast: { on: true } } } }))).toBe("bad_run");
    expect(await code(to("yard/build", { prompt_add: "x" }, ada, { reason: " " }))).toBe("missing_reason");
  });
});

describe("who may", () => {
  test("a channel's admins and the installation's; nobody else, nor a claim in that channel", async () => {
    await to("yard/build", { prompt_add: "Bob's." }, as("bob"));
    await lift("yard/build", as("bob"));
    for (const h of ["mia", "sol-a"]) expect((await refusal(to("yard/build", { prompt_add: "x" }, as(h))))?.status).toBe(403);
    expect((await refusal(to("yard/build", { prompt_add: "x" }, { ...ada, untrusted: true })))?.status).toBe(403);
    expect((await refusal(to("yard/build", { prompt_add: "x" }, { ...as("bob"), sessionKind: "connector" })))?.status).toBe(403);
    // Even an admin agent's claim in a restricted channel, which acts with its role.
    const was = env.snap.files[BUILD]!;
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent").replace("role: member", "role: admin"), [BUILD]: was.replace("access:\n", "access:\n  restricted: true\n") });
    const c = await claimBy("claude-a", await post("yard/build"));
    expect((await refusal(to("yard/build", { prompt_add: "x" }, c.actor)))?.message).toContain("is the channel this claim works in");
    await to("yard/beside", { prompt_add: "x" }, c.actor);
    await apply({ "people/members/claude-a.yaml": member("claude-a", "agent"), [BUILD]: was });
  });

  test("a project's lead in its wake, on a channel that allows it, within its limits", async () => {
    await content.createProject(env.ctx, ada, { slug: "launch", title: "Launch", goal: "Ship.", lead: "lead-a", lead_channel: "yard/leads" });
    const lead = await leadActor("launch");
    // The parent's `reroute: lead` opens nothing beneath it.
    const no = await refusal(to("yard/build", { prompt_add: "x" }, lead));
    expect([no?.status, no?.message]).toEqual([403, "rerouting yard/build, or lifting its reroute, needs a channel admin (ops.reroute: lead opens it to project leads)"]);
    const th = await post("yard/open");
    await to("yard/open", { run: run(NEON), agents: ["neon-a"] }, lead, { reason: "Claude is limited" });
    expect(await row(th)).toMatchObject({ run_key: NEON });
    expect((await listReroutes(env.ctx, lead))).toMatchObject([{ by: "lead-a", can_lift: true }]);
    await lift("yard/open", lead);
    // Only agents of the channel's work and overflow, and no more access than it gives. An admin may do both.
    const outside = { run: run(SOL), agents: ["sol-a"] }, raised = { runtime_mode: "full-access" };
    expect((await refusal(to("yard/open", outside, lead)))?.message).toContain("work and overflow only, not @sol-a");
    expect((await refusal(to("yard/open", raised, lead)))?.message).toContain("above the channel's (auto)");
    await to("yard/open", { runtime_mode: "approval-required" }, lead);
    await to("yard/open", { ...outside, ...raised });
    expect((await rerouteOptions(env.ctx, lead, "yard/open"))).toMatchObject({ may: "lead", agents: [{ handle: "claude-a", works: true }, { handle: "neon-a", works: false }] });
    expect((await rerouteOptions(env.ctx, ada, "yard/open")).agents.map((a) => a.handle)).toContain("sol-a");
    expect((await rerouteOptions(env.ctx, as("mia"), "yard/open"))).toMatchObject({ may: null, agents: [], active: { by: "ada" } });
    // Never the channel its own wake is in, a channel of another project, one that denies them, or outside a wake.
    expect((await refusal(to("yard/leads", { prompt_add: "x" }, lead)))?.message).toContain("is the channel this wake works in");
    expect((await refusal(to("yard/theirs", { prompt_add: "x" }, lead)))?.message).toContain("or the lead of project other in its wake");
    expect((await refusal(to("yard/locked", { prompt_add: "x" }, lead)))?.code).toBe("override_denied");
    expect((await refusal(to("yard/open", { prompt_add: "x" }, as("lead-a"))))?.status).toBe(403);
  });
});

describe("under configuration changes", () => {
  test("a change is worked out from the configuration, never from the reroute, and keeps it on", async () => {
    await to("yard/build", { run: run(SOL), agents: ["sol-a"], max_concurrent: 1 });
    // A channel admin's edit is not taken for a change to the run, which is an installation admin's.
    await apply({ [BUILD]: env.snap.files[BUILD]!.replace("title: build", "title: Build it") }, as("bob"));
    const d = (await views.channelFlow(env.ctx, ada)).channels.find((c) => c.id === "ch_rrbuild")!;
    expect(d).toMatchObject({ run: { model: "claude-opus-5-5" }, workers: ["member:claude-a", "member:bob"], max_concurrent: null, reroute: { by: "ada" } });
    expect((await snapshotFor(env.ctx, env.snap.rev)).channels.get("ch_rrbuild")!.runKey).toBe(CLAUDE);
    expect((await active(env.ctx)).channels.get("ch_rrbuild")).toMatchObject({ runKey: SOL, title: "Build it", workAgents: [id("sol-a")] });
    expect((await claimBy("sol-a", await post("yard/build"))).run.model).toBe("gpt-6.1-sol");
  });

  test("a merge its channel no longer takes it under lifts it: denied, or all its agents gone", async () => {
    const was = env.snap.files[BUILD]!, th = await post("yard/build");
    await to("yard/build", { run: run(SOL), agents: ["sol-a"] });
    await apply({ [BUILD]: was.replace("ops:\n", "ops:\n  run_override: deny\n") });
    expect(await row(th)).toMatchObject({ run_key: CLAUDE });
    expect((await events("reroute.lifted")).at(-1)).toMatchObject({ actor_id: ada.memberId, payload: { why: "configuration" } });
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
    await apply({ [BUILD]: was, "people/members/spare-a.yaml": member("spare-a", "agent") });
    await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id("spare-a")}, ${env.sql.json(advert(SOL) as never)}, now())`;
    await to("yard/build", { run: run(SOL), agents: ["spare-a"] });
    await apply({ "people/members/spare-a.yaml": null });
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
    expect(await row(th)).toMatchObject({ run_key: CLAUDE });
  });

  test("a merge that takes an agent's access away takes it off the reroute, and out of a run under way's secrets", async () => {
    const was = env.snap.files[BUILD]!, narrowed = was.replace("read: [all]", "read: [member:claude-a, member:neon-a, member:bob]");
    const both = { ...advert(SOL, CLAUDE) };
    await env.sql`update hosts set adverts = ${env.sql.json(both as never)} where member_id = ${id("sol-a")}`;
    const th = await post("yard/build");
    const set = await to("yard/build", { agents: ["sol-a", "neon-a"], prompt_add: "Note." });
    const [running, offered] = [await claimBy("sol-a", await post("yard/build")), await offerTo("sol-a", await post("yard/build"))];
    // Control: a merge that leaves its access leaves it on.
    await apply({ [BUILD]: was.replace("title: build", "title: Build it") });
    expect((await listReroutes(env.ctx, ada))[0]!.changes).toContainEqual({ field: "agents", from: "@claude-a", to: "@neon-a, @sol-a" });
    expect((await liveClaim(env.ctx, id("sol-a"), running.claim)).id).toBe(running.claim);
    await apply({ [BUILD]: narrowed });
    expect((await listReroutes(env.ctx, ada))).toMatchObject([{ id: set.id, changes: [{ field: "agents", to: "@neon-a" }, { field: "prompt" }] }]);
    expect((await events("reroute.narrowed")).at(-1)).toMatchObject({ channel_id: "ch_rrbuild", actor_id: ada.memberId, payload: { id: set.id, dropped: [id("sol-a")] } });
    expect(await offerTo("sol-a", th)).toBeNull();
    expect(await code(w.hostClaimActivate(env.ctx, id("sol-a"), offered!.claim_id))).toBe("offer_lapsed");
    expect((await refusal(liveClaim(env.ctx, id("sol-a"), running.claim)))?.message).toContain("no longer qualifies");
    expect((await claimBy("neon-a", th)).prompt).toContain("Note.");
    // Given back, it does not come back by itself.
    await apply({ [BUILD]: was });
    expect(await offerTo("sol-a", await post("yard/build"))).toBeNull();
    // The only one: the reroute goes, and so does its run's access, though the claim keeps the reroute.
    await to("yard/build", { agents: ["sol-a"] });
    const left = await post("yard/build"), last = await claimBy("sol-a", await post("yard/build"));
    await apply({ [BUILD]: narrowed });
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
    expect((await refusal(liveClaim(env.ctx, id("sol-a"), last.claim)))?.message).toContain("no longer qualifies");
    expect((await claimBy("claude-a", left)).prompt).not.toContain("Note.");
    await apply({ [BUILD]: was });
    await env.sql`update hosts set adverts = ${env.sql.json(advert(SOL) as never)} where member_id = ${id("sol-a")}`;
  });

  test("a lead's reroute is judged by a lead's limits too; an admin's with the same agents stays", async () => {
    const OPEN = "channels/yard/open/channel.yaml", was = env.snap.files[OPEN]!;
    await content.createProject(env.ctx, ada, { slug: "judged", title: "Judged", goal: "Ship.", lead: "lead-a", lead_channel: "yard/leads" });
    const lead = await leadActor("judged");
    const fields = { run: run(NEON), agents: ["neon-a"], prompt_add: "The lead's." };
    const merges: [string, string, Record<string, unknown>, boolean][] = [
      ["overflow removed", was.replace("    overflow: [member:neon-a]\n", ""), fields, true],
      ["ops.reroute: lead removed", was.replace("  reroute: lead\n", "  priority: 2\n"), fields, true],
      ["opened to another project's lead only", was.replace("title: open\n", "title: open\nproject: other\n"), fields, true],
      ["runtime_mode lowered under what it took", was.replace("runtime_mode: auto", "runtime_mode: approval-required"), { ...fields, runtime_mode: "auto" }, true],
      ["nothing of it changed", was.replace("title: open\n", "title: Open it\n"), fields, false],
    ];
    for (const [what, text, f, lifts] of merges) {
      expect([what, text === was]).toEqual([what, false]);
      for (const by of [lead, ada]) {
        const th = await post("yard/open");
        const r = await to("yard/open", f, by);
        await apply({ [OPEN]: text });
        const gone = lifts && by === lead;
        expect([what, (await listReroutes(env.ctx, ada)).map((x) => x.id)]).toEqual([what, gone ? [] : [r.id!]]);
        expect([what, (await row(th)).run_key]).toEqual([what, gone ? CLAUDE : NEON]);
        if (gone) expect((await events("reroute.lifted")).at(-1)).toMatchObject({ payload: { id: r.id, why: "configuration" } });
        else await lift("yard/open");
        const o = await offerTo("neon-a", th);
        expect([what, o]).toEqual([what, null]);
        await apply({ [OPEN]: was });
      }
    }
  });

  test("the key takes `lead` alone", () => {
    const bad = (text: string) => { try { compile("cf_test", { ...env.snap.files, [BUILD]: text }); return ""; } catch (e) { if (e instanceof ConfigError) return e.message; throw e; } };
    expect(bad(env.snap.files[BUILD]!.replace("ops:\n", "ops:\n  reroute: everyone\n"))).toContain("reroute");
    expect(env.snap.channels.get("ch_rrbuild")!.ops.reroute).toBeUndefined();
  });
});

describe("the pages, the routes and the CLI", () => {
  test("the thread and its claims say what came from a reroute, and who set it", async () => {
    const th = await post("yard/build");
    await claimBy("claude-a", th).then((c) => w.report(env.ctx, id("claude-a"), c.claim, { outcome: "host_terminating" }));
    await to("yard/build", { run: run(SOL), agents: ["sol-a"], prompt_add: "Short." }, as("bob"));
    await claimBy("sol-a", th);
    const d = await views.threadDetail(env.ctx, ada, th);
    expect(d.run_layer).toMatchObject({ key: SOL, layer: "reroute", by: "bob" });
    expect(d.reroute).toMatchObject({ by: "bob", prompt_add: "Short.", changes: [{ field: "run" }, { field: "agents", to: "@sol-a" }, { field: "prompt" }] });
    expect(d.claims.map((c) => c.reroute)).toEqual([{ id: d.reroute!.id, by: "bob", reason: "the weekly cap", fields: ["agents", "prompt_add", "run"] }, null]);
    expect((await views.channelThreads(env.ctx, as("mia"), "yard/build", {})).channel).toMatchObject({ run_key: SOL, can_reroute: false, reroute: { by: "bob" } });
  });

  test("mue reroute sets, checks, lists, lifts and refuses", async () => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = `${env.ctx.dataDir}/note.md`;
    await Bun.write(dir, "From a file.\n");
    try {
      const token = await createSession(env.ctx, ada.memberId, "cli"), url = `http://127.0.0.1:${server.port}`;
      const cli = async (...args: string[]) => {
        const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: "/nonexistent", MUE_CONFIG_DIR: "/nonexistent", MUE_SERVER: url, MUE_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
        const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code: await p.exited, text: o + e };
      };
      const th = await post("yard/build");
      expect((await cli("reroute")).text).toContain("(none)");
      const args = ["reroute", "yard/build", "--run", SOL, "--agent", "@sol-a", "--agent", "neon-a"];
      expect((await cli(...args, "--check")).text).toContain(`yard/build would change (nothing has):\n  run: ${CLAUDE} -> ${SOL}\n  agents: @claude-a -> @neon-a, @sol-a\n  1 thread not started would move; 0 under way finish as they are\n  @neon-a: does not offer the run\n  @sol-a: offers the run`);
      expect((await cli(...args)).text).toContain("--reason");
      expect(await listReroutes(env.ctx, ada)).toEqual([]);
      expect((await cli(...args, "--prompt-add", `@${dir}`, "--reason", "Claude weekly cap", "--until", "2999-12-24")).text).toContain("yard/build is rerouted until 2999-12-24, 00:00: mue reroute yard/build --lift puts it back");
      expect((await listReroutes(env.ctx, ada))[0]).toMatchObject({ prompt_add: "From a file.\n", reason: "Claude weekly cap" });
      expect((await cli("reroute")).text).toContain("yard/build rerouted by @ada");
      expect((await cli("why", th)).text).toContain(`run chosen by: its channel's reroute, set by @ada; the channel runs ${CLAUDE}\nyard/build rerouted by @ada`);
      expect((await cli("reroute", "yard/build")).text).toContain(`@sol-a: ${SOL}`);
      // Nothing it would pass over is taken: each of these would have lifted, set or listed.
      const refused: [string[], string][] = [
        [["yard/build", "--check", "--lift"], "--lift takes no other flag (got --check)"], [["yard/build", "--lift", "--run", SOL], "--lift takes no other flag (got --run)"],
        [["yard/build", "--lift", "--reason", "x"], "--lift takes no other flag"], [["--lift"], "--lift needs a channel"], [["--check"], "--check needs a channel"],
        [["yard/build", "--model", "x"], "unknown flag --model"], [["yard/build", "--run", NEON, "--agnet", "neon-a", "--reason", "x"], "unknown flag --agnet"],
        [["yard/build", "yard/beside", "--lift"], "unexpected argument 'yard/beside'"], [["yard/build", "--worktree", "--no-worktree", "--reason", "x"], "one of --worktree or --no-worktree"],
      ];
      for (const [args, text] of refused) expect(await cli("reroute", ...args)).toEqual({ code: 2, text: expect.stringContaining(text) });
      const http = (method: string, body: unknown) => fetch(`${url}/v1/channels/ch_rrbuild/reroute`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.status);
      for (const check of ["true", 1, null, {}]) expect(await http("POST", { check, prompt_add: "x", reason: "x" })).toBe(422);
      expect(await http("DELETE", { check: true })).toBe(422);
      expect((await listReroutes(env.ctx, ada))[0]).toMatchObject({ prompt_add: "From a file.\n" });
      expect((await cli("reroute", "yard/build", "--run", NEON, "--agent", "sol-a", "--reason", "x")).code).toBe(4);
      expect((await cli("reroute", "yard/build", "--lift")).text).toContain("yard/build is as configured again");
      expect((await cli("reroute", "yard/build", "--lift")).code).toBe(4);
    } finally {
      server.stop(true);
    }
  }, 30_000); // starts the CLI many times
});

describe("putting an older server back", () => {
  for (const [name, drop] of [["drop-reroutes", dropReroutes], ["drop-run-overrides", dropRunOverrides]] as const) {
    test(`${name} lifts them all, puts every thread back on its channel's run, and takes the key out of every revision`, async () => {
      const [ready, held, failed] = [await post("yard/build"), await post("yard/build"), await post("yard/build")];
      await to("yard/build", { run: run(SOL), agents: ["sol-a"], max_concurrent: 5 });
      await claimBy("sol-a", held);
      await w.report(env.ctx, id("sol-a"), (await claimBy("sol-a", failed)).claim, { outcome: "host_terminating" });
      await env.sql`update threads set state = 'failed' where id = ${failed}`;
      const files = env.snap.files;
      const r = await drop(env.ctx);
      expect(r.revisions).toBeGreaterThan(0);
      for (const th of [ready, held, failed]) expect(await row(th)).toMatchObject({ run_key: CLAUDE, run_workspace: "monorepo" });
      expect(await env.sql`select 1 from config_revisions where files::text ~ 'n  reroute: lead'`).toHaveLength(0);
      expect(await env.sql`select reroutes from config_active`).toEqual([{ reroutes: null }] as never);
      expect(await env.sql`select 1 from channel_slots where channel_id = 'ch_rrbuild' and not retired`).toHaveLength(0);
      expect((await drop(env.ctx)).revisions).toBe(0);
      // Back on the newer server: the configuration is merged again.
      env.ctx.snapshots.clear();
      const cur = (await active(env.ctx)).files, restore: Files = {};
      for (const [p, text] of Object.entries(files)) if (cur[p] !== text) restore[p] = text;
      await apply(restore);
    });
  }
});
