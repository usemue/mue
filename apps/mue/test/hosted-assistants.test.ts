// Hosted assistants (ADR 0027, 0028): people's own agents on a cloud runner, by policy or once an administrator approves,
// against a fake Factory.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import type { Problem } from "../src/domain/problem.ts";
import { createSession, redeem } from "../src/server/auth.ts";
import { answerConnect, askToConnect, collectConnect } from "../src/server/agent-connect.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { ConnectorCore, inbound, type InboundMessage, type OutboxItem } from "../src/server/connectors.ts";
import * as content from "../src/server/content.ts";
import { askForHosting, dropHostingAsk, endHosting } from "../src/server/hosting.ts";
import { buildApp } from "../src/server/http.ts";
import { agentGuide } from "../src/server/install.ts";
import { why as whyThread } from "../src/server/ops.ts";
import { myAgent, noticeOfflineOwnAgents, setMyAgentRun, setUpMyAgent } from "../src/server/own-agents.ts";
import { suspend } from "../src/server/people.ts";
import { dropBudgets, dropHostedAssistants, listRunners } from "../src/server/runners/admin.ts";
import { RunnerLoop } from "../src/server/runners/loop.ts";
import { setSecret } from "../src/server/secrets.ts";
import { needsMe } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { FakeFactory } from "./support/fake-factory.ts";

let env: TestEnv, ada: Actor, fac: FakeFactory, loop: RunnerLoop, core: ConnectorCore;
const sent: OutboxItem[] = [];
const id = (h: string) => env.snap.byHandle.get(h)!;
const as = (h: string): Actor => ({ memberId: id(h), sessionKind: "cli" });
const code = (p: Promise<unknown>) => p.then(() => "none", (e) => (e as Problem).code ?? String(e));
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "hosting test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const INSTALL = (own: string) => ({ "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.replace(/^own_agents:[\s\S]*/m, "").trimEnd()}\nown_agents:\n  kinds: [assistant]\n${own}` });
const HOSTED = (policy: string, budget = "{ max: 100000, warn_at: 80000 }") => INSTALL(`  policy: ${policy}\n  hosted: { runner: assistants, budget: ${budget} }\n`);
const RUNNERS = (extra = "  max_budget: 1000000\n", runs = "{ model: gemini-4-neon, efforts: [medium, high] }") => ({
  "ops/runners.yaml": `assistants:\n  adapter: factory\n  secret: factory-key\n  base_url: ${fac.url}\n  agents: []\n  runs: [${runs}]\n  workspaces: [main]\n  environments: { droid: env-1 }\n  runtime_mode: auto\n${extra}`,
});
const run = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await loop.tick();
    await loop.settle();
  }
};
const LANE = "schema: 1\nid: ch_desk\ntitle: Desk\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high, runtime_mode: full-access }\naccess:\n  grants:\n    read: [role:member]\n    post: [role:member]\n";
/** What the person's agent offers on a machine of theirs, connected now or `ago`. */
const machine = (agent: string, ago = "0 seconds") => env.sql`
  insert into hosts (id, member_id, adverts, last_seen_at, leads) values (${id(agent)}, ${id(agent)}, ${env.sql.json({ workspaces: ["home"], capacity: 1, runtime_mode: "auto", runs: [{ provider: "codex", model: "gpt-6", efforts: ["medium"] }] })}, now() - ${ago}::interval, true)
  on conflict (id) do update set last_seen_at = excluded.last_seen_at`;
let n = 0;
const dm = async (h: string, text: string) => {
  const m: InboundMessage = { app: "pa", workspace: "T1", channel: `D${h}`, thread: `D${h}`, id: `m${++n}`, user: `U${h}`, text, mention: false, top_level: true, dm: true };
  const out = await inbound(env.ctx, "fake", m);
  env.snap = await active(env.ctx);
  return out;
};
const slugOf = async (h: string) => (await env.sql<{ slug: string; t: string }[]>`select slug, lead_thread_id t from projects where owner_id = ${id(h)} and kind_of = 'assistant' and not paused and concluded_at is null order by id desc limit 1`)[0]!;
const conclude = async (h: string) => content.concludeProject(env.ctx, as(h), (await slugOf(h)).slug, {});
const session = async (h: string) => {
  const [r] = await env.sql<{ ref: { id: string } }[]>`select ref from runner_sessions where thread_id = ${(await slugOf(h)).t} and ended_at is null and ref is not null`;
  return r ? fac.sessions.get(r.ref.id)! : null;
};
const answer = async (h: string, text: string, credits = 5000) => {
  const s = (await session(h))!;
  fac.say(s, text);
  fac.finish(s, credits);
  await run();
};
const said = async (h: string, kind: "post" | "notice") => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${(await slugOf(h)).t} and kind = ${kind} and author_id is distinct from ${id(h)} order by created_at, id`).map((m) => m.body);
const view = async (h: string) => (await myAgent(env.ctx, as(h))).hosting;
const cards = async () => (await needsMe(env.ctx, ada)).review.filter((q: any) => q.action?.type === "own_agent.host") as any[];
const row = async (h: string) => (await env.sql`select run, hosting, hosting_by from own_agents where agent_id = ${id(`${h}-agent`)}`)[0];
const live = async (h: string) => (await env.sql`select 1 from hosts where runner = 'assistants' and member_id = ${id(`${h}-agent`)} and pruned_at is null`).length;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  fac = new FakeFactory();
  const people = ["bea", "cal", "dan", "eve", "fay", "gus", "hal", "ivy", "jon", "kim", "lou", "max", "ned", "oli"];
  await merge({
    ...Object.fromEntries(people.map((h) => [`people/members/${h}.yaml`, `id: mb_h${h}\nname: ${h}\nkind: human\nrole: member\n`])),
    "channels/desk/channel.yaml": LANE, "secrets.yaml": "factory-key: { description: Factory }\ns-pa: { description: pa }\n",
    "ops/connectors.yaml": "fake:\n  apps:\n    pa: { kind: assistant, dm: true, secret: s-pa }\n", ...RUNNERS(), ...HOSTED("local_first"),
  });
  await setSecret(env.ctx, ada, "factory-key", "fk-good");
  await content.createProject(env.ctx, ada, { slug: "assistant", title: "Assistant", goal: "Help one person.", lead: "claude", lead_channel: "desk" });
  await content.editProject(env.ctx, ada, "assistant", { set: {}, kind: true });
  for (const h of people) await env.sql`insert into connector_identities (connector, workspace, external_user, member_id) values ('fake', 'T1', ${`U${h}`}, ${id(h)})`;
  core = new ConnectorCore(env.ctx);
  core.register("fake", { send: async (i) => { sent.push(i); return `out.${sent.length}`; }, signInUrl: async () => "", signedIn: async () => null });
  loop = new RunnerLoop(env.ctx);
  await run();
});
beforeEach(async () => {
  await merge({ ...RUNNERS(), ...HOSTED("local_first") });
});
afterAll(async () => {
  loop.stop();
  await loop.settle();
  fac.close();
  await env.close();
});

describe("configuration", () => {
  const refused = (changes: Record<string, string>) => {
    try {
      compile("cf_x", { ...env.snap.files, ...changes });
      return "";
    } catch (e) {
      return ((e as { invalid?: { message: string }[] }).invalid ?? []).map((i) => i.message).join("; ") || String(e);
    }
  };
  test("a limit for each person and for the account are said, as a number or as unlimited", () => {
    for (const policy of ["local_only", "local_first", "cloud"]) expect(refused(HOSTED(policy))).toBe("");
    expect(refused(HOSTED("cloud", "{ max: unlimited }"))).toBe("");
    expect(refused({ ...HOSTED("cloud"), ...RUNNERS("  max_budget: unlimited\n  capacity: unlimited\n") })).toBe("");
    expect(refused(INSTALL("  policy: cloud\n"))).toContain("needs a cloud runner");
    expect(refused(RUNNERS(""))).toContain("max_budget: say what");
    expect(refused(INSTALL("  policy: cloud\n  hosted: { runner: assistants }\n"))).not.toBe("");
    for (const bad of ["0", "1.5", "lots"]) expect(refused(HOSTED("cloud", `{ max: ${bad} }`))).not.toBe("");
    for (const bad of ["{ max: 10, warn_at: 10 }", "{ max: unlimited, warn_at: 5 }"]) expect(refused(HOSTED("cloud", bad))).toContain("warn_at");
  });
  test("the runner is there, and for people's own agents alone", () => {
    expect(refused(INSTALL("  hosted: { runner: nope, budget: { max: 5 } }\n"))).toContain("no runner 'nope'");
    const lead = { "people/members/sup.yaml": "id: mb_sup\nname: sup\nkind: agent\nrole: member\n" };
    expect(refused({ ...lead, "ops/runners.yaml": RUNNERS()["ops/runners.yaml"].replace("agents: []", "agents: [sup]") })).toContain("for people's own agents alone");
    expect(refused(RUNNERS("  max_budget: 5\n  work: { budget: { max: 5 } }\n"))).toContain("take no channel work there");
  });
});

test("a runner that hosts nobody yet works all the same", async () => {
  expect((await listRunners(env.ctx, ada)).runners).toMatchObject([{ name: "assistants", state: "working", agents: [], hosted: [] }]);
});

describe("policy: cloud", () => {
  test("a first message gives the person's agent the runner, and it answers in the DM with nothing to set up", async () => {
    await merge(HOSTED("cloud"));
    const first = await dm("bea", "Plan my week");
    expect(first).toMatchObject({ action: "started" });
    expect((first as any).own_agent).toBeUndefined();
    expect(env.snap.members.get(id("bea-agent"))!.teams).toBeUndefined();
    expect(await row("bea")).toMatchObject({ hosting: "policy", hosting_by: null, run: { adapter: "factory", model: "gemini-4-neon", effort: "medium", workspace: "main" } });
    await run();
    const s = (await session("bea"))!;
    // The channel asks for full-access on T3 Code: it runs at the runner's ceiling instead.
    expect(s.settings).toMatchObject({ model: "gemini-4-neon", reasoningEffort: "medium", autonomyLevel: "medium" });
    expect(fac.heard(s).at(-1)).toContain("Plan my week");
    await answer("bea", "Here is your week.");
    await core.drain("fake");
    expect(sent.at(-1)).toMatchObject({ channel: "Dbea", text: expect.stringContaining("Here is your week.") });
    expect(await view("bea")).toMatchObject({ on: true, allowed: true, vendor: "Factory", spent: "5,000 of 100,000 Factory credits this month" });
  });

  test("its person chooses among what the runner offers, and not what is not there", async () => {
    await merge(HOSTED("cloud"));
    const me = await setMyAgentRun(env.ctx, as("bea"), { run: "factory/default:gemini-4-neon:high", workspace: "main" });
    expect(me.agent!.run).toMatchObject({ workspace: "main", offered: true });
    expect(await code(setMyAgentRun(env.ctx, as("bea"), { run: "factory/default:opus-5-5:high", workspace: "main" }))).toBe("run_not_offered");
    expect(await code(setMyAgentRun(env.ctx, as("bea"), { run: "factory/default:gemini-4-neon:high", workspace: "home" }))).toBe("workspace_not_offered");
    expect(await code(setMyAgentRun(env.ctx, { ...as("bea"), sessionKind: "claim", claimId: "cl_x" }, { run: "factory/default:gemini-4-neon:medium", workspace: "main" }))).toBe("forbidden");
  });

  test("a model taken out of the runner's list: it goes on with the first there is", async () => {
    await merge({ ...HOSTED("cloud"), ...RUNNERS(undefined, "{ model: opus-5-5, efforts: [low] }") });
    await run(1);
    expect((await row("bea"))!["run"]).toMatchObject({ model: "opus-5-5", effort: "low" });
    await merge(RUNNERS());
    await run(1);
    expect((await row("bea"))!["run"]).toMatchObject({ model: "gemini-4-neon", effort: "medium" });
  });

  test("one whose person has a machine keeps it, and one who waited from before gets the runner", async () => {
    const first = await dm("cal", "Hello?");
    expect(first).toMatchObject({ own_agent: { needs: "setup", hosting: true } });
    await dm("dan", "Hello?");
    await machine("dan-agent", "2 days");
    await setMyAgentRun(env.ctx, as("dan"), { run: "codex:gpt-6:medium", workspace: "home" });
    await run(1);
    expect([(await row("cal"))?.["hosting"] ?? null, await live("cal")]).toEqual([null, 0]);
    await merge(HOSTED("cloud"));
    await run();
    expect((await row("cal"))!["hosting"]).toBe("policy");
    expect(fac.heard((await session("cal"))!).at(-1)).toContain("Hello?");
    expect([(await row("dan"))!["hosting"], await live("dan")]).toEqual([null, 0]);
    // They may move without asking anyone.
    expect(await view("dan")).toMatchObject({ on: false, allowed: true });
    await answer("cal", "Hi.");
  });

  test("from cloud to local_first, who nobody approved is taken off at once and told; back, it goes on", async () => {
    await merge(HOSTED("cloud"));
    await dm("cal", "More work");
    await run();
    const s = (await session("cal"))!;
    await merge(HOSTED("local_first"));
    expect((await content.getProject(env.ctx, as("cal"), (await slugOf("cal")).slug)).lead_problem!.code).toBe("not_hosted");
    await run();
    expect([(await row("cal"))!["run"], await live("cal"), fac.computers.has(s.computer), s.archived || s.status !== "running"]).toEqual([null, 0, false, true]);
    expect((await said("cal", "notice")).at(-1)).toContain("does not run in the cloud any more");
    await run(2);
    expect(await said("cal", "notice")).toHaveLength(1);
    expect((await said("cal", "notice"))[0]).toContain("or ask for a hosted one");
    await merge(HOSTED("cloud"));
    await run();
    expect(fac.heard((await session("cal"))!).at(-1)).toContain("More work");
    await answer("cal", "Done.");
  });
});

test("hosting turned off for everyone: nobody is told to ask for what is not there", async () => {
  await merge(HOSTED("cloud"));
  await dm("lou", "Hello");
  await run();
  await answer("lou", "Hi.");
  await merge(HOSTED("local_only"));
  const problem = (await content.getProject(env.ctx, as("lou"), (await slugOf("lou")).slug)).lead_problem!;
  expect(problem.code).toBe("not_hosted");
  expect(problem.text).toEndWith("@lou can connect a machine.");
  await run(1);
  expect((await said("lou", "notice")).at(-1)).toEndWith("You can connect a machine of your own: http://test/agent");
});

describe("local_first: asking", () => {
  test("a person asks once, in their own session; administrators get one card, and may not be bypassed", async () => {
    const first = await dm("eve", "Help me write");
    expect(first).toMatchObject({ own_agent: { needs: "setup", hosting: true, url: "http://test/agent" } });
    expect(await view("eve")).toMatchObject({ on: false, allowed: false, asked_at: null, refused: null, spent: null });
    for (const kind of ["claim", "connector"] as const) expect(await code(askForHosting(env.ctx, { ...as("eve"), sessionKind: kind }))).toBe("forbidden");
    expect(await code(setMyAgentRun(env.ctx, as("eve"), { run: "factory/default:gemini-4-neon:medium", workspace: "main" }))).toBe("not_hosted");
    await Promise.all([askForHosting(env.ctx, as("eve")), askForHosting(env.ctx, as("eve"))]);
    const [card, ...more] = await cards();
    expect(more).toEqual([]);
    expect(card.options).toEqual(["approve", "reject"]);
    expect(card.body).toContain("@eve asks for a cloud computer for their assistant, @eve-agent");
    expect(card.body).toContain("up to 100,000 Factory credits a month");
    expect((await view("eve"))!.asked_at).not.toBeNull();
    expect(await code(w.answerAsk(env.ctx, as("eve"), card.id, "approve"))).toBe("forbidden");
    expect(await code(w.answerAsk(env.ctx, { ...ada, sessionKind: "claim", claimId: "cl_x" }, card.id, "approve"))).toBe("forbidden");
    await run(1);
    expect(await cards()).toHaveLength(1);
  });

  test("turned down: they are told, and may ask again", async () => {
    await w.answerAsk(env.ctx, ada, (await cards())[0].id, "reject");
    expect((await said("eve", "notice")).at(-1)).toContain("@ada turned down your request");
    expect(await view("eve")).toMatchObject({ allowed: false, asked_at: null, refused: { what: "rejected", by: "ada" } });
    await askForHosting(env.ctx, as("eve"));
    await dropHostingAsk(env.ctx, as("eve"));
    expect(await cards()).toEqual([]);
    expect(await code(dropHostingAsk(env.ctx, as("eve")))).toBe("nothing_asked");
  });

  test("approved with one click: what they had written is answered", async () => {
    await askForHosting(env.ctx, as("eve"));
    await w.answerAsk(env.ctx, ada, (await cards())[0].id, "approve");
    expect(await row("eve")).toMatchObject({ hosting: "approved", hosting_by: ada.memberId });
    await run();
    expect(fac.heard((await session("eve"))!).at(-1)).toContain("Help me write");
    await answer("eve", "Of course.");
    await core.drain("fake");
    expect(sent.filter((x) => x.channel === "Deve").map((x) => x.text).join("\n")).toContain("approved your hosted assistant");
    expect(sent.at(-1)!.text).toContain("Of course.");
  });

  test("a card nobody can approve any more goes: its person was suspended, or hosting was turned off", async () => {
    await dm("fay", "Hi");
    await askForHosting(env.ctx, as("fay"));
    expect(await cards()).toHaveLength(1);
    await suspend(env.ctx, ada, "fay", true);
    await run(1);
    expect(await cards()).toHaveLength(0);
    await suspend(env.ctx, ada, "fay", false);
    await askForHosting(env.ctx, as("fay"));
    const [card] = await cards();
    await merge(HOSTED("local_only"));
    expect(await code(w.answerAsk(env.ctx, ada, card.id, "approve"))).toBe("hosting_off");
    await run(1);
    expect(await cards()).toHaveLength(0);
    expect(await code(askForHosting(env.ctx, as("fay")))).toBe("hosting_off");
    expect(await view("fay")).toBeNull();
  });

  test("another model on the machine they have leaves a request waiting; a machine connected now settles it", async () => {
    await dm("oli", "Hi");
    await askForHosting(env.ctx, as("oli"));
    await machine("oli-agent");
    const choose = () => setMyAgentRun(env.ctx, as("oli"), { run: "codex:gpt-6:medium", workspace: "home" });
    // Connected by hand: choosing what it runs is the last step.
    await choose();
    expect(await cards()).toEqual([]);
    await askForHosting(env.ctx, as("oli"));
    await choose();
    expect(await cards()).toHaveLength(1);
    expect((await view("oli"))!.asked_at).not.toBeNull();
    const { url, secret } = await askToConnect(env.ctx, { name: "laptop", runs: [{ provider: "codex", model: "gpt-6", efforts: ["medium"] }], workspaces: ["home"] }, "here");
    await answerConnect(env.ctx, { ...as("oli"), sessionKind: "browser" }, { code: new URL(url).searchParams.get("code")!, approve: true, run: "codex:gpt-6:medium", workspace: "home" });
    expect(await cards()).toHaveLength(1);
    expect(await collectConnect(env.ctx, secret, null)).toMatchObject({ state: "connected" });
    expect(await cards()).toEqual([]);
  });

  test("a new machine connected by hand settles a request too, with a run chosen before", async () => {
    await machine("oli-agent", "3 days");
    expect((await row("oli"))!["run"]).not.toBeNull();
    await askForHosting(env.ctx, as("oli"));
    // The machine they asked to leave is back: their request stands.
    await machine("oli-agent");
    expect(await cards()).toHaveLength(1);
    const { command } = await setUpMyAgent(env.ctx, as("oli"));
    expect(await cards()).toHaveLength(1);
    await redeem(env.ctx, /--ticket '([^']+)'/.exec(command)![1]!, ["host"], "host", "new");
    expect(await cards()).toEqual([]);
    expect((await view("oli"))!.asked_at).toBeNull();
  });
});

describe("moving and ending", () => {
  test("hosting turned off for everyone, and on again: who was approved is back on the runner", async () => {
    expect((await row("eve"))!["run"]).toBeNull();
    await run();
    expect(await view("eve")).toMatchObject({ on: true, allowed: true });
  });

  test("to a machine of their own and back, while they are approved; the computer goes with it", async () => {
    await dm("eve", "And now?");
    await run();
    await answer("eve", "Now this.");
    const [before] = await env.sql<{ machine_id: string }[]>`select machine_id from runner_machines where thread_id = ${(await slugOf("eve")).t}`;
    await machine("eve-agent");
    await setMyAgentRun(env.ctx, as("eve"), { run: "codex:gpt-6:medium", workspace: "home" });
    await run();
    expect([await live("eve"), fac.computers.has(before!.machine_id)]).toEqual([0, false]);
    expect(await view("eve")).toMatchObject({ on: false, allowed: true });
    const mine = (await listRunners(env.ctx, ada)).runners[0]!;
    expect(mine.hosted!.find((x) => x.agent === "eve-agent")).toMatchObject({ on: false, person: "eve", by: "ada" });
    expect(mine.agents).not.toContain("eve-agent");
    await askForHosting(env.ctx, as("eve"));
    expect(await cards()).toEqual([]);
    expect(await view("eve")).toMatchObject({ on: true });
  });

  test("an administrator stops hosting one person: their run ends now, they are told, and the policy does not bring it back", async () => {
    await env.sql`delete from hosts where id = ${id("eve-agent")}`;
    await dm("eve", "A long job");
    await run();
    const s = (await session("eve"))!;
    expect(await code(endHosting(env.ctx, as("eve"), "eve"))).toBe("forbidden");
    await endHosting(env.ctx, ada, "eve");
    expect(await env.sql`select 1 from claims where member_id = ${id("eve-agent")} and status <> 'ended'`).toHaveLength(0);
    expect((await said("eve", "notice")).at(-1)).toContain("@ada stopped hosting your assistant");
    await merge(HOSTED("cloud"));
    await run();
    expect([(await row("eve"))!["hosting"], await live("eve"), fac.computers.has(s.computer)]).toEqual(["ended", 0, false]);
    expect(await view("eve")).toMatchObject({ on: false, allowed: false, refused: { what: "ended", by: "ada" } });
    expect(await code(endHosting(env.ctx, ada, "eve-agent"))).toBe("not_hosted");
    // They may still ask, and an administrator say yes.
    await askForHosting(env.ctx, as("eve"));
    await w.answerAsk(env.ctx, ada, (await cards())[0].id, "approve");
    await run();
    expect(fac.heard((await session("eve"))!).at(-1)).toContain("A long job");
    await answer("eve", "Done.");
  });
});

describe("each person's budget", () => {
  test("counts all of their conversations, warns their assistant, then stops it and tells them, also in the next one", async () => {
    await merge(HOSTED("cloud", "{ max: 20000, warn_at: 9000 }"));
    await dm("gus", "One");
    await run();
    await answer("gus", "First.", 10_000);
    const digests = async () => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${(await slugOf("gus")).t} and kind = 'digest'`).map((m) => m.body);
    expect(await digests()).toEqual([expect.stringContaining("10,000 of 20,000")]);
    if ((await session("gus"))!.status === "running") await answer("gus", "Noted.", 0);
    // `/mue new`: another conversation, on the same budget.
    await conclude("gus");
    await dm("gus", "Two");
    await run();
    await answer("gus", "Second.", 10_000);
    await dm("gus", "Three");
    await run();
    expect(await said("gus", "notice")).toEqual([expect.stringContaining("has used its budget for this month: 20,000 of 20,000 Factory credits")]);
    expect((await content.getProject(env.ctx, as("gus"), (await slugOf("gus")).slug)).lead_problem).toMatchObject({ code: "budget_spent", text: expect.stringContaining("own_agents.hosted") });
    await conclude("gus");
    await dm("gus", "Four");
    await run();
    expect(await said("gus", "notice")).toHaveLength(1);
    expect(await session("gus")).toBeNull();
    // Another person's is their own; the runner's total holds both.
    await dm("hal", "Mine");
    await run();
    expect(await session("hal")).not.toBeNull();
    await answer("hal", "Yours.", 100);
    // Without a limit, it goes on.
    await merge(HOSTED("cloud", "{ max: unlimited }"));
    await run();
    expect(fac.heard((await session("gus"))!).at(-1)).toContain("Four");
    expect(await view("gus")).toMatchObject({ spent: "20,000 Factory credits this month" });
    await answer("gus", "Fourth.");
  });
});

describe("more people than slots", () => {
  const awake = async () => (await env.sql<{ h: string }[]>`select member_id h from claims where kind = 'lead' and status <> 'ended'`).map((c) => env.snap.members.get(c.h)!.own_agent_of!);
  const project = async (h: string) => content.getProject(env.ctx, as(h), (await slugOf(h)).slug);
  /** Its answer is given and its wake over; the slot is free until the next pass. */
  const finish = async (h: string) => {
    const live = await env.sql<{ ref: { id: string } }[]>`select s.ref from runner_sessions s join claims c on c.id = s.wake_claim_id where c.member_id = ${id(`${h}-agent`)} and c.status <> 'ended'`;
    for (const { ref } of live) {
      const s = fac.sessions.get(ref.id)!;
      fac.say(s, "Done.");
      fac.finish(s, 0);
    }
    for (let i = 0; i < 4 && (await awake()).includes(h); i++) await run(1);
  };
  /** The one that has the slot, once it was told. */
  const next = async () => {
    await run();
    const [h, ...more] = await awake();
    expect(more).toEqual([]);
    return h!;
  };
  const drain = async () => {
    for (await run(); (await awake()).length; await run()) for (const h of new Set(await awake())) await finish(h);
  };
  const ONE = "  max_budget: unlimited\n  capacity: 1\n";
  beforeEach(async () => {
    await merge({ ...HOSTED("cloud", "{ max: unlimited }"), ...RUNNERS("  max_budget: unlimited\n") });
    await drain();
  });

  test("each has their turn while all go on writing, and who waits is told", async () => {
    for (const h of ["ivy", "jon", "kim"]) {
      await dm(h, "Hello");
      await drain();
    }
    await merge(RUNNERS(ONE));
    for (const h of ["kim", "jon", "ivy"]) await dm(h, "Again");
    const served: string[] = [];
    for (let i = 0; i < 9; i++) {
      const h = await next();
      served.push(h);
      expect(await project(h)).toMatchObject({ lead_problem: null, lead_runtime: { text: null } });
      // A normal wait: said as where the lead is, never as a fault.
      for (const x of ["ivy", "jon", "kim"].filter((x) => x !== h)) {
        const text = expect.stringContaining(`@${x}-agent is waiting for a free slot`);
        expect(await project(x)).toMatchObject({ lead_problem: null, lead_runtime: { text } });
        const { slug } = await slugOf(x);
        expect((await content.listProjects(env.ctx, as(x))).find((p) => p.slug === slug)!.lead_problem).toBeNull();
        expect((await myAgent(env.ctx, as(x))).agent!.projects[0]).toMatchObject({ problem: null, waiting: text });
      }
      if (h !== "jon") expect((await whyThread(env.ctx, ada, (await slugOf("jon")).t)).reasons.join()).toContain("waiting for a free slot");
      await finish(h);
      await dm(h, "And more"); // before the slot is given again
    }
    expect(served).toEqual(["ivy", "jon", "kim", "ivy", "jon", "kim", "ivy", "jon", "kim"]);
  });

  test("who joins does not go before who waited already, and is not kept waiting by them", async () => {
    await merge(RUNNERS(ONE));
    await dm("jon", "A long job");
    expect(await next()).toBe("jon");
    // Nothing of kim's waits, so nothing is wrong.
    expect(await project("kim")).toMatchObject({ lead_problem: null });
    expect((await project("kim")).lead_runtime!.text ?? "").not.toContain("free slot");
    await dm("ivy", "Me too");
    const served: string[] = [];
    for (const joins of ["max", "ned", null, null, null, null]) {
      if (joins) await dm(joins, "I am new");
      await run(1);
      const [h] = await awake();
      await finish(h!);
      await dm(h!, "And more");
      served.push(await next());
    }
    expect(served).toEqual(["ivy", "jon", "max", "ivy", "ned", "jon"]);
  });

  test("two conversations of one person take one turn each", async () => {
    const { t: first } = await slugOf("ivy");
    await content.createProject(env.ctx, as("ivy"), { kind: "assistant", goal: "More help." });
    const { t: second } = await slugOf("ivy");
    expect(second).not.toBe(first);
    await drain();
    await merge(RUNNERS("  max_budget: unlimited\n  capacity: 2\n"));
    for (const t of [first, second]) await w.reply(env.ctx, as("ivy"), t, "Go on");
    await dm("kim", "One thing");
    await run(1);
    expect((await awake()).toSorted()).toEqual(["ivy", "kim"]);
  });
  afterAll(async () => {
    await merge(RUNNERS("  max_budget: unlimited\n"));
    await drain();
  });
});

test("an offline notice is for who runs on a machine: a runner's row does not count as one", async () => {
  await merge(HOSTED("cloud"));
  for (const h of ["dan", "hal"]) await dm(h, "Still there?");
  await run(1);
  await env.sql`update members set created_at = created_at - interval '3 days'`;
  await env.sql`update messages set created_at = created_at - interval '3 days' where thread_id = any(select lead_thread_id from projects where kind_of = 'assistant')`;
  const before = await said("hal", "notice");
  await noticeOfflineOwnAgents(env.ctx);
  expect(await said("hal", "notice")).toEqual(before);
  expect((await said("dan", "notice")).at(-1)).toContain("offline for more than a day");
});

test("mue agent-host asks, takes back with --cancel, and ends another's with --end", async () => {
  const server = Bun.serve({ port: 0, fetch: buildApp(env.ctx).fetch });
  const mue = async (h: string, ...args: string[]) => {
    const p = Bun.spawn(["bun", "src/cli/main.ts", ...args], { env: { PATH: process.env["PATH"]!, MUE_CONFIG_DIR: "/nonexistent", MUE_SERVER: `http://127.0.0.1:${server.port}`, MUE_TOKEN: await createSession(env.ctx, id(h), "cli") }, stdout: "pipe", stderr: "pipe" });
    return `${await new Response(p.stdout).text()}${await new Response(p.stderr).text()}`;
  };
  try {
    // What it does not know would else ask for the caller.
    for (const [args, why] of [[["--stop", "cal"], "agent host has no --stop"], [["cal"], "unexpected argument 'cal'"], [["--end", "cal", "dan"], "unexpected argument 'dan'"], [["--end", "eve", "--cancel"], "one of --end or --cancel"]] as const) expect(await mue("ada", "agent-host", ...args)).toContain(why);
    expect(await cards()).toEqual([]);
    expect(await myAgent(env.ctx, ada)).toMatchObject({ agent: null });
    expect(await mue("fay", "agent-host")).toContain("You asked for a hosted one");
    expect(await mue("fay", "agent-host", "--cancel")).toContain("Ask for a hosted one: mue agent-host");
    expect(await cards()).toEqual([]);
    expect(await mue("fay", "agent-host", "--end", "eve")).toContain("forbidden");
    expect(await mue("ada", "runners")).toContain("hosts @eve-agent for @eve, approved by @ada");
    // Who approved it is gone: it was an approval all the same.
    await merge({ "people/members/zed.yaml": "id: mb_zed\nname: zed\nkind: human\nrole: admin\n" });
    await askForHosting(env.ctx, as("kim"));
    await w.answerAsk(env.ctx, as("zed"), (await cards())[0].id, "approve");
    expect(await mue("ada", "runners")).toContain("hosts @kim-agent for @kim, approved by @zed");
    await merge({ "people/members/zed.yaml": null });
    expect(await mue("ada", "runners")).toMatch(/hosts @kim-agent for @kim, approved \S+ ago/);
    expect((await listRunners(env.ctx, ada)).runners[0]!.hosted!.find((x) => x.person === "kim")).toMatchObject({ hosting: "approved", by: null });
    expect(await mue("ada", "agent-host", "--end", "@eve")).toContain("ended");
    expect((await row("eve"))!["hosting"]).toBe("ended");
  } finally {
    void server.stop(true);
  }
}, 30_000); // starts the CLI many times

test("the set-up guide names the way to a hosted one", () => {
  expect(agentGuide("http://m.test", { policy: "local_first" })).toContain("ask their\nMue administrator");
  expect(agentGuide("http://m.test", { policy: "local_first", hosted: {} })).toContain("http://m.test/agent");
});

describe("going back", () => {
  const files = async () => (await env.sql<{ files: Record<string, string> }[]>`select files from config_revisions`).map((r) => r.files);
  const own = async () => ({ hosted: (await env.sql`select 1 from own_agents where hosting is not null or run->>'adapter' = 'factory'`).length, asks: (await env.sql`select 1 from questions where action->>'type' = 'own_agent.host' and answered_at is null`).length });
  test("drop-hosted-assistants takes every new key and value out of every stored revision, and leaves budgets", async () => {
    await merge({ ...HOSTED("cloud", "{ max: unlimited }"), ...RUNNERS("  max_budget: unlimited\n  capacity: unlimited\n") });
    await askForHosting(env.ctx, as("fay"));
    await dropHostedAssistants(env.ctx);
    for (const f of await files()) {
      expect(f["ops/installation.yaml"]).not.toMatch(/hosted|policy: cloud/);
      expect(f["ops/runners.yaml"] ?? "").not.toMatch(/unlimited/);
      compile("cf_x", f);
    }
    expect((await files()).some((f) => f["ops/runners.yaml"]?.includes("max_budget: 1000000"))).toBe(true);
    expect(await own()).toEqual({ hosted: 0, asks: 0 });
    env.ctx.snapshots.clear();
    env.snap = await active(env.ctx);
  });
  test("drop-runners --budgets takes them out too", async () => {
    await merge({ ...HOSTED("cloud"), ...RUNNERS("  max_budget: unlimited\n  capacity: 50\n") });
    await dropBudgets(env.ctx);
    for (const f of await files()) {
      expect(`${f["ops/installation.yaml"]}${f["ops/runners.yaml"] ?? ""}`).not.toMatch(/hosted|policy: cloud|max_budget|capacity: (unlimited|50)/);
      compile("cf_x", f);
    }
    expect(await own()).toEqual({ hosted: 0, asks: 0 });
  });
});
