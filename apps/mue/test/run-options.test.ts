// A run's model options (ADR 0023): `process.run.options`, `mue reroute --option`, `mue override --option`. What a
// wrapper advertises, which runs match it, what is refused and what `why` says, and the rollback.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parse } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { configOf, onModel, reroutedRun } from "../src/domain/reroute.ts";
import { droppedOptions } from "../src/domain/run-adapters.ts";
import { advertRuns, changedOptions, joinOptions, optionProblem, optionsByModel, optionsText, optionValue, parseOption, type RunOption, withOptions } from "../src/domain/run-key.ts";
import type { RunSpec } from "../src/schema/config.ts";
import { authenticate, createSession, issueTicket } from "../src/server/auth.ts";
import { active, createDraft, dropReroutes, dropRunOptions, dropRunOverrides, mergeDraft, snapshotFor } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { why } from "../src/server/ops.ts";
import { overrideRun, type OverrideInput } from "../src/server/override.ts";
import { liftReroute, listReroutes, rerouteOptions, setReroute } from "../src/server/reroute.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { editChannel } from "../src/web/channel-yaml.ts";

const FAST: RunOption = { id: "fastMode", type: "boolean" }, ULTRA: RunOption = { id: "ultracode", type: "boolean" };
const TIER: RunOption = { id: "serviceTier", type: "select", values: ["default", "priority"] };
const OPUS = "claudeAgent:claude-opus-5-5:high", NEXT = "claudeAgent:claude-opus-5-6:high", SOL = "codex:gpt-6.1-sol:high";

describe("options, as typed, matched and merged", () => {
  test("key=value: true and false are switches, nothing after the = takes it off", () => {
    expect(["fastMode=true", "ultracode=false", "serviceTier=priority", "n=3", "a=b=c", "fastMode="].map(parseOption))
      .toEqual([["fastMode", true], ["ultracode", false], ["serviceTier", "priority"], ["n", "3"], ["a", "b=c"], ["fastMode", null]]);
    for (const bad of ["fastMode", "=true", "", " = ", "fast mode=true"]) expect(parseOption(bad)).toBeNull();
  });
  test("a value is the descriptor's type, however it was written", () => {
    expect([true, "true", false, "false", "yes", 1].map((v) => optionValue(FAST, v))).toEqual([true, true, false, false, undefined, undefined]);
    expect(["priority", "fast", true].map((v) => optionValue(TIER, v))).toEqual(["priority", undefined, undefined]);
    expect(optionValue({ id: "n", type: "select", values: ["3", "true"] }, 3)).toBe("3");
    expect(optionValue({ id: "n", type: "select", values: ["3", "true"] }, true)).toBe("true");
  });
  test("changes set, take off and leave the rest; clearing starts from none", () => {
    expect(changedOptions({ a: true, b: "x" }, { b: null, c: 1 })).toEqual({ a: true, c: 1 });
    expect(changedOptions({ a: true, b: "x" }, { c: false }, true)).toEqual({ c: false });
    expect([optionsText({ b: "x", a: true }), optionsText({})]).toEqual(["a=true, b=x", "none"]);
    expect([withOptions({ a: true }, true), withOptions({}), withOptions(undefined), withOptions({}, true)]).toEqual([" with a=true", "", "", " with no options"]);
  });
  test("an advert says which it does not take; one from an older wrapper takes none", () => {
    const a = { runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"], options: [FAST, TIER] }, { provider: "claudeAgent", model: "claude-opus-5-6", efforts: ["high"] }] };
    expect(optionProblem(a, OPUS, { fastMode: "true", serviceTier: "priority" })).toBeNull();
    expect(optionProblem(a, OPUS, { ultracode: true, serviceTier: "fast", fastMode: 2 }))
      .toBe("claude-opus-5-5 takes no option ultracode; serviceTier is default or priority, not fast; fastMode is true or false, not 2 (it takes fastMode, serviceTier (default or priority))");
    expect(optionProblem(a, NEXT, { fastMode: true })).toBe("claude-opus-5-6 takes no option fastMode (that wrapper advertises none for it)");
    // Nothing asked, or a run it does not offer at all: not this question.
    expect([optionProblem(a, NEXT, {}), optionProblem(a, SOL, { fastMode: true })]).toEqual([null, null]);
    expect(optionsByModel([a])).toEqual({ "claudeAgent:claude-opus-5-5": [FAST, TIER] });
    expect(joinOptions([[TIER], [FAST, { ...TIER, values: ["flex", "default"] }]])).toEqual([{ ...TIER, values: ["default", "priority", "flex"] }, FAST]);
  });
  test("a reroute's run: options alone keep the run, and another model starts with none", () => {
    const run = { adapter: "t3code", workspace: "w", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high", options: { ultracode: true } } as RunSpec;
    const { workspace: _, options: _o, ...same } = run as RunSpec & { adapter: "t3code" };
    expect(reroutedRun(run, onModel({ options: { fastMode: true } }, run))).toEqual({ ...run, options: { ultracode: true, fastMode: true } });
    expect(reroutedRun(run, onModel({ options: { ultracode: null } }, run))).toEqual({ ...same, workspace: "w" });
    expect(reroutedRun(run, onModel({ options: { fastMode: true }, clear_options: true }, run)).options).toEqual({ fastMode: true });
    expect(reroutedRun(run, { run: { ...same, effort: "low" } })).toEqual({ ...run, effort: "low" });
    expect(reroutedRun(run, { run: { adapter: "t3code", provider: "codex", model: "gpt" }, options: { serviceTier: "priority" } }).options).toEqual({ serviceTier: "priority" });
    expect(reroutedRun(run, { run: { adapter: "t3code", provider: "codex", model: "gpt" } }).options).toBeUndefined();
    // Judged for one model, they change no other's.
    const later = { ...run, model: "claude-opus-5-6" };
    expect(reroutedRun(later, onModel({ options: { fastMode: true } }, run))).toEqual(later);
    expect(reroutedRun(later, onModel({ clear_options: true }, run))).toEqual(later);
    expect(reroutedRun({ ...run, effort: "low" }, onModel({ options: { fastMode: true } }, run)).options).toEqual({ ultracode: true, fastMode: true });
  });
  test("an advert is read for what is a run and an option in it; an older wrapper's stays as it is", () => {
    const old = [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["default", "high"] }, { provider: "codex", model: "gpt" }, { adapter: "t3code", provider: "codex", model: "gpt", efforts: [] }];
    expect(advertRuns(old)).toEqual(old);
    const p = { provider: "p", model: "m" };
    expect(advertRuns([null, "x", 1, [], {}, { provider: "p" }, { ...p, model: 2 }, { ...p, efforts: "high" }, { ...p, efforts: [null] }, { ...p, adapter: null }])).toEqual([]);
    expect(advertRuns([{ ...p, options: [null, 1, { id: 3, type: "boolean" }, { id: "a", type: "text" }, { id: "b", type: "select", values: "abc" }, { id: "c", type: "select", values: [null, "x"] }, FAST] }]))
      .toEqual([{ ...p, options: [{ id: "c", type: "select", values: ["x"] }, FAST] }]);
    expect(advertRuns([{ ...p, options: "abc" }])).toEqual([{ ...p, options: [] }]);
    for (const none of [undefined, null, "abc", {}]) expect(advertRuns(none)).toEqual([]);
  });
  test("an edit on the flow canvas keeps a channel's options, and writes the ones it is given", () => {
    const yaml = "process:\n  run: { adapter: t3code, workspace: w, provider: p, model: m, options: { fastMode: true } }\n";
    const run = { adapter: "t3code", workspace: "w2", provider: "p", model: "m" };
    expect(parse(editChannel(yaml, { run: { ...run, options: { fastMode: true, serviceTier: "priority" } } })).process.run).toEqual({ ...run, options: { fastMode: true, serviceTier: "priority" } });
    expect(parse(editChannel(yaml, { run })).process.run).toEqual(run);
  });
});

let env: TestEnv;
let ada: Actor;
const id = (h: string) => env.snap.byHandle.get(h)!;
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof Problem ? e : Promise.reject(e)));
const said = async (p: Promise<unknown>) => { const e = await refusal(p); return [e?.code, e?.message]; };
const run = (key: string) => { const [provider, model, effort] = key.split(":") as [string, string, string]; return { adapter: "t3code", provider, model, effort }; };
const channel = (name: string, options: string, model = "claude-opus-5-5") =>
  `schema: 1\nid: ch_op${name}\ntitle: ${name}\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: ${model}, effort: high${options ? `, options: ${options}` : ""} }\n  exits:\n    done: { kind: settle, description: done }\n    next:\n      kind: settle\n      description: on\n      create:\n        - { id: next, channel: ../plain, title: Next }\n    ask:\n      kind: wait\n      description: ask\n      ask: { pattern: question, to: owner }\naccess:\n  grants:\n    read: [all]\n    post: [all]\n    reply: [all]\n    work: [member:new-a, member:old-a]\n`;
const member = (h: string) => `id: mb_op${h.replace(/-/g, "")}\nname: ${h}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n`;
/** `new-a`'s wrapper says what its models take; `old-a`'s is from before options. */
const NEW_ADVERT = {
  workspaces: ["monorepo"], capacity: 50, scripts: false, runtime_mode: "full-access",
  runs: [{ ...run(OPUS), efforts: ["high"], options: [FAST, ULTRA] }, { ...run(NEXT), efforts: ["high"], options: [ULTRA] }, { ...run(SOL), efforts: ["high"], options: [TIER] }].map(({ adapter: _, effort: _e, ...r }) => r),
};
const OLD_ADVERT = { ...NEW_ADVERT, runs: NEW_ADVERT.runs.map(({ options: _, ...r }) => r) };
const advertise = (h: string, a: unknown) => env.sql`insert into hosts (id, member_id, adverts, last_seen_at) values (${id(h)}, ${id(h)}, ${env.sql.json(a as never)}, now())
  on conflict (id) do update set adverts = excluded.adverts`;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada, files, "options test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = configOf(await active(env.ctx));
}
const post = async (ch: string) => (await w.postRoot(env.ctx, ada, ch, { title: `Work in ${ch}`, body: "Do it." })).id;
const row = async (th: string) => (await env.sql<{ run_key: string; resume_host_id: string | null; run_override: any }[]>`select * from threads where id = ${th}`)[0]!;
const offerTo = (h: string, th: string | null = null) => w.offer(env.ctx, id(h), th);
/** `h` runs `th`, asks, and is answered: it is ready again, held for the wrapper that ran it. */
async function answered(h: string, th: string) {
  const c = await claimBy(h, th);
  await w.exitThread(env.ctx, c.actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
  const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
  await w.answerAsk(env.ctx, ada, q!.id, "This.");
  expect((await row(th)).resume_host_id).toBe(id(h));
}
async function claimBy(h: string, th: string) {
  const o = await offerTo(h, th);
  if (!o?.claim_token) throw new Error(`no offer of ${th} to ${h}`);
  const { actor } = await authenticate(env.ctx, o.claim_token);
  await w.claim(env.ctx, actor, th);
  return { actor, run: o.run as { options?: unknown; model: string } };
}
const to = (ch: string, fields: Record<string, unknown>, more: { until?: string; check?: boolean } = {}) => setReroute(env.ctx, ada, ch, { fields, reason: "faster today", ...more });
/** The options a thread runs with, as `why` says: `toMatchObject` takes any object for an empty one. */
const optionsOf = async (th: string) => (await why(env.ctx, ada, th)).layer?.options;
const over = (th: string, input: OverrideInput) => overrideRun(env.ctx, ada, th, input);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/members/new-a.yaml": member("new-a"), "people/members/old-a.yaml": member("old-a"),
    "channels/opts/channel.yaml": "schema: 1\nid: ch_opopts\ntitle: Opts\n",
    "channels/opts/plain/channel.yaml": channel("plain", ""),
    "channels/opts/fast/channel.yaml": channel("fast", "{ fastMode: true }"),
    "channels/opts/newer/channel.yaml": channel("newer", "", "claude-opus-5-6"),
    "channels/opts/leads/channel.yaml": channel("leads", "").replace("[member:new-a, member:old-a]", "[]"),
  });
  await advertise("new-a", NEW_ADVERT);
  await advertise("old-a", OLD_ADVERT);
});
afterAll(() => env.close());
beforeEach(async () => {
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed', 'waiting', 'blocked')`;
  for (const r of await listReroutes(env.ctx, ada)) await liftReroute(env.ctx, ada, r.channel.path);
});

describe("in configuration", () => {
  const problems = (options: string) => {
    try { compile("cf_test", { ...env.snap.files, "channels/opts/plain/channel.yaml": channel("plain", options) }); return ""; } catch (e) { if (e instanceof ConfigError) return e.message; throw e; }
  };
  test("process.run.options takes single values, and nothing else", () => {
    expect(problems("{ fastMode: true, serviceTier: priority, n: 3 }")).toBe("");
    expect(env.snap.channels.get("ch_opfast")!.run!.options).toEqual({ fastMode: true });
    for (const bad of ["{ a: { b: 1 } }", "{ a: [1] }", "{ a: null }", '{ "": true }', '{ a: "" }', "[fastMode]", "fastMode"]) expect(problems(bad)).toContain("options");
  });
});

describe("matching", () => {
  test("a run with options goes to a wrapper whose model takes them, and is handed them; one without is as before", async () => {
    const th = await post("opts/fast");
    expect(await offerTo("old-a", th)).toBeNull();
    const y = await why(env.ctx, ada, th);
    expect(y).toMatchObject({ candidates: ["@new-a"], reasons: ["@old-a: claude-opus-5-5 takes no option fastMode (that wrapper advertises none for it)"], layer: { key: OPUS, options: { fastMode: true }, layer: "channel" } });
    expect((await claimBy("new-a", th)).run.options).toEqual({ fastMode: true });
    expect("options" in (await claimBy("old-a", await post("opts/plain"))).run).toBe(false);
  });

  test("threads a wrapper cannot take never crowd out the one it can", async () => {
    for (let i = 0; i < 7; i++) await post("opts/fast");
    const plain = await post("opts/plain");
    expect((await offerTo("old-a"))?.thread.id).toBe(plain);
  });

  test("a thread held for a wrapper that no longer takes its options is free for the others", async () => {
    const th = await post("opts/fast"), c = await claimBy("new-a", th);
    await w.exitThread(env.ctx, c.actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "This.");
    expect((await row(th)).resume_host_id).toBe(id("new-a"));
    await advertise("old-a", NEW_ADVERT);
    expect(await offerTo("old-a", th)).toBeNull();
    await advertise("new-a", OLD_ADVERT);
    expect((await claimBy("old-a", th)).run.options).toEqual({ fastMode: true });
    await advertise("new-a", NEW_ADVERT);
    await advertise("old-a", OLD_ADVERT);
  });

  test("a staged run says what its agent does not take", async () => {
    const th = await post("opts/fast");
    await w.runThread(env.ctx, ada, th, { for: "old-a", mode: "now" });
    expect(await offerTo("old-a", th)).toBeNull();
    expect((await why(env.ctx, ada, th)).run?.blockers).toEqual(["@old-a: claude-opus-5-5 takes no option fastMode (that wrapper advertises none for it)"]);
  });

  test("a pin whose options changed since says so, and a re-pin takes the new ones", async () => {
    const th = await post("opts/plain");
    await apply({ "channels/opts/plain/channel.yaml": channel("plain", "{ ultracode: true }") });
    expect((await why(env.ctx, ada, th)).reasons[0]).toMatch(/pinned to r\d+'s run claudeAgent:claude-opus-5-5:high with no options in workspace monorepo; the active r\d+ runs claudeAgent:claude-opus-5-5:high with ultracode=true/);
    await w.threadVerb(env.ctx, ada, th, "repin", {});
    expect((await claimBy("new-a", th)).run.options).toEqual({ ultracode: true });
    await apply({ "channels/opts/plain/channel.yaml": channel("plain", "") });
  });

  test("a re-pin that changes only the options lets go of the last wrapper; one that changes nothing of the run does not", async () => {
    const th = await post("opts/plain");
    await answered("old-a", th);
    await apply({ "channels/opts/plain/channel.yaml": channel("plain", "").replace("title: plain", "title: Plain") });
    await w.threadVerb(env.ctx, ada, th, "repin", {});
    expect((await row(th)).resume_host_id).toBe(id("old-a"));
    await apply({ "channels/opts/plain/channel.yaml": channel("plain", "{ ultracode: true }") });
    await w.threadVerb(env.ctx, ada, th, "repin", {});
    expect((await row(th)).resume_host_id).toBeNull();
    expect((await claimBy("new-a", th)).run.options).toEqual({ ultracode: true });
    await apply({ "channels/opts/plain/channel.yaml": channel("plain", "") });
  });
});

describe("a wrapper's malformed advert", () => {
  const [good] = NEW_ADVERT.runs;
  const shapes: [string, unknown[]][] = [
    ["runs: [null]", [null, ...NEW_ADVERT.runs]], ["options: [null]", [{ ...good, options: [null] }]], ["options: abc", [{ ...good, options: "abc" }]],
    ["values: abc", [{ ...good, options: [{ id: "fastMode", type: "select", values: "abc" }] }]], ["efforts: [null]", [{ ...good, efforts: [null] }]], ["efforts: 3", [{ ...good, efforts: 3 }]],
  ];
  test("keeps no other agent from its work, sent now or stored before", async () => {
    const app = buildApp(env.ctx);
    const call = async (path: string, body: unknown, auth = "") => (await app.fetch(new Request(`http://test${path}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) }))).json() as Promise<Record<string, any>>;
    const { token } = await call("/v1/host/enrol", { ticket: await issueTicket(env.ctx, "host", id("new-a"), null) });
    try {
      for (const how of ["sent", "stored"]) for (const [what, runs] of shapes) {
        await advertise("new-a", NEW_ADVERT);
        const held = await post("opts/fast");
        await answered("new-a", held);
        const plain = await post("opts/plain");
        if (how === "stored") await advertise("new-a", { ...NEW_ADVERT, runs });
        else expect([what, (await call("/v1/host/hello", { version: "test", ...NEW_ADVERT, runs }, token))["member"]]).toEqual([what, "new-a"]);
        expect([how, what, (await offerTo("old-a"))?.thread.id]).toEqual([how, what, plain]);
        await offerTo("new-a");
        for (const th of [held, plain]) {
          await why(env.ctx, ada, th);
          await views.threadDetail(env.ctx, ada, th);
        }
        await views.members(env.ctx, ada);
        await rerouteOptions(env.ctx, ada, "opts/fast");
        await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
        await env.sql`update threads set state = 'cancelled', claim_id = null where id = any(${[held, plain]})`;
      }
      // What is sound in it is kept.
      await call("/v1/host/hello", { version: "test", ...NEW_ADVERT, runs: [null, ...NEW_ADVERT.runs] }, token);
      expect((await env.sql<{ adverts: any }[]>`select adverts from hosts where id = ${id("new-a")}`)[0]!.adverts.runs).toEqual(NEW_ADVERT.runs);
    } finally {
      await advertise("new-a", NEW_ADVERT);
    }
  });
});

describe("mue reroute", () => {
  const NEWER = "channels/opts/plain/channel.yaml";
  const on56 = () => apply({ [NEWER]: channel("plain", "", "claude-opus-5-6") }), on55 = () => apply({ [NEWER]: channel("plain", "") });

  test("options alone change the model they were judged for: a thread pinned to another keeps its run, and it says so", async () => {
    await on56();
    const th = await post("opts/plain");
    await on55();
    const now = await post("opts/plain");
    const warnings = ["1 not started is pinned to another model than claudeAgent:claude-opus-5-5, and keeps its options: mue repin moves it to the channel's run"];
    for (const check of [true, false]) expect(await to("opts/plain", { options: { fastMode: true } }, { check })).toMatchObject({ waiting: 1, stuck: [], warnings, changes: [{ field: "options", from: "none", to: "fastMode=true" }] });
    expect(await why(env.ctx, ada, th)).toMatchObject({ candidates: ["@new-a", "@old-a"], layer: { key: NEXT, layer: "channel", by: null }, reroute: null });
    expect(await why(env.ctx, ada, now)).toMatchObject({ candidates: ["@new-a"], layer: { key: OPUS, options: { fastMode: true }, layer: "reroute" }, reroute: { by: "ada", changes: [{ field: "options" }] } });
    expect(await optionsOf(th)).toEqual({});
    const o = await claimBy("old-a", th);
    expect([o.run.model, "options" in o.run]).toEqual(["claude-opus-5-6", false]);
    // Its claim was under the reroute, which changed nothing of it.
    expect((await views.threadDetail(env.ctx, ada, th))).toMatchObject({ reroute: null, claims: [{ reroute: { by: "ada", fields: [] } }] });
    await claimBy("new-a", now);
    expect((await views.threadDetail(env.ctx, ada, now)).claims[0]!.reroute!.fields).toEqual(["options"]);
  });

  test("one that changes more than options moves the threads that keep theirs too", async () => {
    await on56();
    await post("opts/plain");
    await on55();
    expect(await to("opts/plain", { options: { fastMode: true } }, { check: true })).toMatchObject({ waiting: 0, warnings: [expect.stringContaining("1 not started is pinned")] });
    expect(await to("opts/plain", { options: { fastMode: true }, prompt_add: "Note." }, { check: true })).toMatchObject({ waiting: 1, warnings: [expect.stringContaining("1 not started is pinned")] });
  });

  test("runs_on: owner: a thread is stuck by the run and options it is pinned to, not the channel's of now", async () => {
    const MINE = "channels/opts/mine/channel.yaml";
    const mine = (options: string, model?: string) => apply({ [MINE]: channel("mine", options, model).replace("access:\n", "ops:\n  runs_on: owner\naccess:\n") });
    const managed = (h: string) => ({ [`people/members/${h}.yaml`]: `${member(h)}manager: ada\n` });
    try {
      // Her agent takes no options, and this thread asks for none.
      await apply(managed("old-a"));
      await mine("", "claude-opus-5-6");
      const plain = await post("opts/mine");
      await mine("");
      const now = await post("opts/mine");
      const r = await to("opts/mine", { options: { fastMode: true } });
      expect(r.stuck).toEqual([{ thread: now, why: `runs_on: owner, and none of @ada's agents here offers ${OPUS} with fastMode=true: claude-opus-5-5 takes no option fastMode (that wrapper advertises none for it)` }]);
      expect((await why(env.ctx, ada, plain)).candidates).toEqual(["@old-a"]);
      expect((await why(env.ctx, ada, now)).candidates).toEqual([]);
      await claimBy("old-a", plain);
      await liftReroute(env.ctx, ada, "opts/mine");
      // This one asks for an option that the one agent left does not take, on a channel whose run has none now.
      await claimBy("old-a", now);
      await apply(managed("new-a"));
      await mine("{ ultracode: true }", "claude-opus-5-6");
      const ultra = await post("opts/mine");
      await mine("");
      expect((await why(env.ctx, ada, ultra)).candidates).toEqual(["@new-a"]);
      expect((await to("opts/mine", { agents: ["old-a"] })).stuck).toEqual([{ thread: ultra, why: `runs_on: owner, and none of @ada's agents here offers ${NEXT} with ultracode=true: claude-opus-5-6 takes no option ultracode (that wrapper advertises none for it)` }]);
      expect((await why(env.ctx, ada, ultra)).candidates).toEqual([]);
    } finally {
      await apply({ "people/members/new-a.yaml": member("new-a"), "people/members/old-a.yaml": member("old-a") });
    }
  });

  test("a merge to another model lifts a reroute of options alone: new threads are offered, without them", async () => {
    for (const fields of [{ options: { fastMode: true } }, { options: { fastMode: true }, clear_options: true }]) {
      await on55();
      const before = await post("opts/plain"), ran = await post("opts/plain");
      await to("opts/plain", fields);
      const c = await claimBy("new-a", ran);
      expect(c.run.options).toEqual({ fastMode: true });
      await on56();
      expect(await listReroutes(env.ctx, ada)).toEqual([]);
      const th = await post("opts/plain");
      expect(await why(env.ctx, ada, th)).toMatchObject({ candidates: ["@new-a", "@old-a"], layer: { key: NEXT, layer: "channel" }, reroute: null });
      expect(await optionsOf(th)).toEqual({});
      expect("options" in (await claimBy("old-a", th)).run).toBe(false);
      expect("options" in (await claimBy("old-a", before)).run).toBe(false);
      // The run under way is still said as it started.
      expect(await why(env.ctx, ada, ran)).toMatchObject({ layer: { options: { fastMode: true }, layer: "reroute" } });
    }
    await on55();
  });

  test("a merge to another model leaves the rest of a reroute on, and one that keeps the model all of it", async () => {
    await to("opts/plain", { options: { fastMode: true }, prompt_add: "Note." });
    await apply({ [NEWER]: channel("plain", "").replace("title: plain", "title: Plain") });
    expect((await listReroutes(env.ctx, ada))[0]!.changes.map((c) => c.field)).toEqual(["options", "prompt"]);
    const old = await post("opts/plain");
    await on56();
    expect((await listReroutes(env.ctx, ada))[0]!.changes.map((c) => c.field)).toEqual(["prompt"]);
    const th = await post("opts/plain");
    expect(await why(env.ctx, ada, th)).toMatchObject({ candidates: ["@new-a", "@old-a"], layer: { layer: "channel" }, reroute: { changes: [{ field: "prompt" }] } });
    expect(await optionsOf(th)).toEqual({});
    expect(await why(env.ctx, ada, old)).toMatchObject({ candidates: ["@new-a"], layer: { layer: "reroute", options: { fastMode: true } }, reroute: { changes: [{ field: "options" }, { field: "prompt" }] } });
    await on55();
  });

  test("a merge that lifts it lets go of a thread kept for the conversation it had", async () => {
    await to("opts/plain", { options: { fastMode: true } });
    const th = await post("opts/plain");
    await answered("new-a", th);
    await on56();
    expect((await row(th)).resume_host_id).toBeNull();
    await on55();
  });

  test("changes the options alone, on top of the channel's, until it is lifted", async () => {
    const before = await post("opts/fast");
    const r = await to("opts/fast", { options: { ultracode: true } });
    expect(r.changes).toEqual([{ field: "options", from: "fastMode=true", to: "fastMode=true, ultracode=true" }]);
    expect(r.agents).toEqual([{ handle: "new-a", offers: true, offline: null }, { handle: "old-a", offers: false, offline: null, refuses: "claude-opus-5-5 takes no option fastMode; claude-opus-5-5 takes no option ultracode (that wrapper advertises none for it)" }]);
    expect((await why(env.ctx, ada, before))).toMatchObject({ layer: { layer: "reroute", by: "ada", options: { fastMode: true, ultracode: true }, channel_options: { fastMode: true } }, reroute: { changes: r.changes } });
    expect((await claimBy("new-a", before)).run.options).toEqual({ fastMode: true, ultracode: true });
    const after = await post("opts/fast");
    await liftReroute(env.ctx, ada, "opts/fast");
    expect((await claimBy("new-a", after)).run.options).toEqual({ fastMode: true });
  });

  test("takes one off, or all, which opens the channel to a wrapper that takes none", async () => {
    const th = await post("opts/fast");
    expect((await to("opts/fast", { options: { fastMode: null } })).changes).toEqual([{ field: "options", from: "fastMode=true", to: "none" }]);
    await to("opts/fast", { clear_options: true });
    expect("options" in (await claimBy("old-a", th)).run).toBe(false);
  });

  test("with a run: another model starts with none of the channel's", async () => {
    expect((await to("opts/fast", { run: run(NEXT) })).changes).toEqual([{ field: "run", from: OPUS, to: NEXT }, { field: "options", from: "fastMode=true", to: "none" }]);
    await to("opts/fast", { run: run(SOL), options: { serviceTier: "priority" } });
    expect((await claimBy("new-a", await post("opts/fast"))).run).toMatchObject({ model: "gpt-6.1-sol", options: { serviceTier: "priority" } });
  });

  test("lifts itself when its time has passed, and lets go of a thread kept for the conversation it had", async () => {
    const th = await post("opts/plain"), c = await claimBy("new-a", th);
    await w.exitThread(env.ctx, c.actor, th, { exit: "ask", ask: { body: "Which?", options: [] } });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "This.");
    expect((await row(th)).resume_host_id).toBe(id("new-a"));
    expect((await to("opts/plain", { options: { fastMode: true } }, { until: new Date(Date.now() + 12 * 3_600_000).toISOString() })).until).not.toBeNull();
    expect((await row(th)).resume_host_id).toBeNull();
    await env.sql`update channel_reroutes set until = now() - interval '1 second' where lifted_at is null`;
    await w.sweep(env.ctx);
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
    expect("options" in (await claimBy("new-a", th)).run).toBe(false);
  });

  test("an option nobody's model takes is refused, checked or set, naming it", async () => {
    for (const check of [true, false]) {
      expect(await said(to("opts/newer", { options: { fastMode: true } }, { check }))).toEqual(["option_not_offered",
        `no agent chosen for opts/newer runs ${NEXT} with fastMode=true: @new-a: claude-opus-5-6 takes no option fastMode (it takes ultracode); @old-a: claude-opus-5-6 takes no option fastMode (that wrapper advertises none for it)`]);
    }
    expect((await said(to("opts/plain", { run: run(SOL), options: { serviceTier: "fast" } })))[1]).toContain("serviceTier is default or priority, not fast");
    expect((await said(to("opts/plain", { options: { fastMode: null } })))[0]).toBe("nothing_changes");
    expect((await said(to("opts/plain", { options: { fastMode: { on: true } } })))[0]).toBe("bad_reroute");
    expect((await said(to("opts/plain", { options: { "": true } })))[0]).toBe("bad_run");
    expect(await listReroutes(env.ctx, ada)).toEqual([]);
  });

  test("what each agent's models take is shown to whoever may set one", async () => {
    const o = await rerouteOptions(env.ctx, ada, "opts/fast");
    expect(o.options).toEqual({ fastMode: true });
    expect(o.agents.map((a) => [a.handle, a.options])).toContainEqual(["new-a", { "claudeAgent:claude-opus-5-5": [FAST, ULTRA], "claudeAgent:claude-opus-5-6": [ULTRA], "codex:gpt-6.1-sol": [TIER] }]);
    expect(o.agents.map((a) => [a.handle, a.options])).toContainEqual(["old-a", {}]);
  });

  test("a lead that runs as the channel does gets them, and one that could not wake is named; a person's choice for their own agent does not", async () => {
    await env.sql`update hosts set leads = true where member_id = any(${[id("new-a"), id("old-a")]})`;
    await content.createProject(env.ctx, ada, { slug: "opt-new", title: "New", goal: "Go.", lead: "new-a", lead_channel: "opts/leads" });
    await content.createProject(env.ctx, ada, { slug: "opt-old", title: "Old", goal: "Go.", lead: "old-a", lead_channel: "opts/leads" });
    const r = await to("opts/leads", { options: { fastMode: true } });
    expect(r.leads).toMatchObject([{ handle: "new-a", offers: true, why: null }, { handle: "old-a", offers: false, why: "@old-a's wrapper does not offer the options #opts/leads runs this lead with: claude-opus-5-5 takes no option fastMode (that wrapper advertises none for it)." }]);
    for (const slug of ["opt-new", "opt-old"]) await content.leadMessage(env.ctx, ada, slug, "Wake.");
    expect(await w.offer(env.ctx, id("old-a"), null, false, "lead")).toBeNull();
    const o = await w.offer(env.ctx, id("new-a"), null, false, "lead");
    expect(o?.run).toMatchObject({ model: "claude-opus-5-5", options: { fastMode: true } });
    expect(await views.threadDetail(env.ctx, ada, o!.thread.id)).toMatchObject({ run_layer: { layer: "reroute", options: { fastMode: true } }, reroute: { changes: [{ field: "options" }] } });
  });
});

describe("mue override", () => {
  test("changes one thread's options, with or without a run, and puts them back", async () => {
    const th = await post("opts/plain");
    expect(await over(th, { options: { fastMode: true } })).toMatchObject({ run_key: OPUS, options: { fastMode: true }, layer: "thread" });
    expect(await over(th, { options: { ultracode: true } })).toMatchObject({ options: { fastMode: true, ultracode: true } });
    expect(await offerTo("old-a", th)).toBeNull();
    expect(await over(th, { options: { ultracode: "true" }, clear_options: true })).toMatchObject({ options: { ultracode: "true" } });
    expect(await over(th, { run: run(SOL), options: { serviceTier: "priority" } })).toMatchObject({ run_key: SOL, options: { serviceTier: "priority" } });
    const d = await views.threadDetail(env.ctx, ada, th);
    expect(d).toMatchObject({ run_layer: { options: { serviceTier: "priority" }, channel_options: {} }, run_options: { "codex:gpt-6.1-sol": [TIER] } });
    expect(await over(th, { run: null })).toMatchObject({ run_key: OPUS, options: {}, layer: "channel" });
    expect("options" in (await claimBy("old-a", th)).run).toBe(false);
  });

  test("a whole run on the channel's model keeps the channel's options, unless it has its own", async () => {
    const th = await post("opts/fast");
    expect(await over(th, { run: run(OPUS) })).toMatchObject({ options: { fastMode: true } });
    expect((await row(th)).run_override.options).toBeUndefined();
    expect(await over(th, { run: run(OPUS), clear_options: true })).toMatchObject({ options: {} });
    expect("options" in (await claimBy("old-a", th)).run).toBe(false);
  });

  test("a lineage takes a run and its options at each step; options alone name no run for its other steps", async () => {
    const th = await post("opts/fast");
    expect(await said(over(th, { options: { ultracode: true }, lineage: true }))).toEqual(["missing_field", "options for a whole lineage need the run they are for: its later steps may run other models"]);
    await over(th, { run: run(OPUS), options: { ultracode: true }, lineage: true });
    const c = await claimBy("new-a", th);
    expect(c.run.options).toEqual({ fastMode: true, ultracode: true });
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    const [next] = await env.sql<{ id: string }[]>`select id from threads where parent_id = ${th}`;
    expect((await claimBy("new-a", next!.id)).run.options).toEqual({ fastMode: true, ultracode: true });
  });

  test("on a claimed thread it says the options that run started with, not the channel's of now", async () => {
    const th = await post("opts/plain");
    await claimBy("new-a", th);
    await to("opts/plain", { options: { fastMode: true } });
    const r = await over(th, { run: run(SOL), options: { serviceTier: "priority" }, lineage: true });
    expect(r.options).toEqual({});
    expect(r).toMatchObject({ run_key: OPUS, lineage_run: SOL, lineage_options: { serviceTier: "priority" } });
    expect(await optionsOf(th)).toEqual({});
    expect((await why(env.ctx, ada, th))).toMatchObject({ reasons: expect.not.arrayContaining([expect.stringContaining("fastMode")]) });
  });

  test("says the options kept for later steps, the first channel's too, and names them where a step skips them", async () => {
    const th = await post("opts/fast");
    const r = await over(th, { run: run(OPUS), options: { ultracode: true }, lineage: true });
    expect(r).toMatchObject({ lineage_run: OPUS, lineage_options: { fastMode: true, ultracode: true } });
    expect("lineage_options" in (await over(th, { run: run(OPUS), lineage: true }))).toBe(false);
    expect((await over(th, { run: run(OPUS), clear_options: true, lineage: true })).lineage_options).toEqual({});
    await over(th, { run: run(OPUS), options: { ultracode: true }, lineage: true });
    const c = await claimBy("new-a", th);
    await advertise("new-a", OLD_ADVERT);
    await w.exitThread(env.ctx, c.actor, th, { exit: "next" });
    const [next] = await env.sql<{ id: string }[]>`select id from threads where parent_id = ${th}`;
    const skipped = { key: OPUS, options: { fastMode: true, ultracode: true }, why: "no agent that may take this thread offered it with those options" };
    expect((await why(env.ctx, ada, next!.id)).layer).toMatchObject({ layer: "channel", skipped });
    expect((await views.threadDetail(env.ctx, ada, next!.id)).run_layer).toMatchObject({ skipped });
    await advertise("new-a", NEW_ADVERT);
  });

  test("refuses what no agent takes, what changes nothing, and options on a clear", async () => {
    const th = await post("opts/newer");
    expect(await said(over(th, { options: { fastMode: true } }))).toEqual(["option_not_offered", expect.stringContaining("claude-opus-5-6 takes no option fastMode (it takes ultracode)")]);
    expect((await said(over(th, { options: { fastMode: null } })))[0]).toBe("nothing_changes");
    expect((await said(over(th, { run: null, options: { fastMode: true } })))[0]).toBe("bad_field");
    expect((await said(over(th, { options: { fastMode: [1] } })))[0]).toBe("bad_run");
    expect((await row(th)).run_override).toBeNull();
  });
});

describe("the CLI", () => {
  test("--option, --clear-options and --until 12h on both verbs, and what the models take", async () => {
    const app = buildApp(env.ctx);
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    try {
      const token = await createSession(env.ctx, ada.memberId, "cli");
      const cli = async (...args: string[]) => {
        const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: "/nonexistent", MUE_CONFIG_DIR: "/nonexistent", MUE_SERVER: `http://127.0.0.1:${server.port}`, MUE_TOKEN: token }, stdout: "pipe", stderr: "pipe" });
        const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { code: await p.exited, text: o + e };
      };
      const start = Date.now();
      expect((await cli("reroute", "opts/plain", "--option", "fastMode=true", "--until", "12h", "--reason", "faster")).text).toContain("options: none -> fastMode=true");
      const [r] = await listReroutes(env.ctx, ada);
      expect(Math.round((new Date(r!.until!).getTime() - start) / 3_600_000)).toBe(12);
      const shown = (await cli("reroute", "opts/plain")).text;
      expect(shown).toContain("claudeAgent:claude-opus-5-5 takes fastMode, ultracode");
      expect(shown).toContain("codex:gpt-6.1-sol takes serviceTier (default or priority)");
      expect((await cli("reroute", "opts/newer", "--check", "--option", "fastMode=true")).text).toContain("takes no option fastMode (it takes ultracode)");
      const th = await post("opts/fast");
      expect((await cli("override", th, "--option", "fastMode=", "--option", "ultracode=true")).text).toContain(`${th} runs ${OPUS} with ultracode=true (this thread's override)`);
      expect((await cli("why", th)).text).toContain("options: ultracode=true");
      expect((await cli("override", th, "--clear-options")).text).toContain(`${th} runs ${OPUS} (this thread's override)`);
      const kept = await cli("override", th, "--run", OPUS, "--option", "ultracode=true", "--lineage");
      expect(kept.text).toContain(`the lineage's later steps run ${OPUS} with fastMode=true, ultracode=true, where`);
      expect((await cli("override", th, "--run", OPUS, "--clear-options", "--lineage")).text).toContain(`later steps run ${OPUS} with no options, where`);
      await over(th, { run: run(NEXT) });
      await over(th, { run: run(OPUS), options: { ultracode: true }, lineage: true });
      await over(th, { run: run(NEXT) });
      expect((await cli("why", th)).text).toContain(`the lineage's override ${OPUS} with fastMode=true, ultracode=true does not apply`);
      for (const bad of [["reroute", "opts/plain", "--option", "fastMode"], ["override", th, "--clear", "--option", "a=b"], ["override", th], ["reroute", "opts/plain", "--option", "a=b", "--until", "soon", "--reason", "x"]]) expect((await cli(...bad)).code).toBe(2);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});

describe("rolling back", () => {
  test("the options come out of T3 Code's runs, comments kept, and nothing else changes", () => {
    const files = {
      "channels/a/channel.yaml": "process:\n  # why\n  run: { adapter: t3code, model: m, options: { fastMode: true }, effort: high } # keep\n",
      "channels/_base.yaml": "process:\n  run:\n    options:\n      fastMode: true\n    model: m\n",
      "channels/b/channel.yaml": "process:\n  run: { options: { fastMode: true } }\n",
      "channels/c/channel.yaml": "process:\n  run: { adapter: t3code, model: m }\n",
    };
    const out = droppedOptions(files);
    expect(Object.keys(out).sort()).toEqual(["channels/_base.yaml", "channels/a/channel.yaml", "channels/b/channel.yaml"]);
    expect(out["channels/a/channel.yaml"]).toContain("# why");
    expect(out["channels/a/channel.yaml"]).toContain("# keep");
    expect(parse(out["channels/a/channel.yaml"]!).process.run).toEqual({ adapter: "t3code", model: "m", effort: "high" });
    expect(parse(out["channels/b/channel.yaml"]!).process.run).toEqual({});
  });

  for (const [name, drop] of [["drop-run-options", dropRunOptions], ["drop-reroutes", dropReroutes], ["drop-run-overrides", dropRunOverrides]] as const) {
    test(`${name} takes them out of every stored revision, pinned ones too`, async () => {
      await apply({ "channels/opts/fast/channel.yaml": channel("fast", "{ fastMode: true }") });
      const pinned = await post("opts/fast");
      const [{ rev } = { rev: "" }] = await env.sql<{ rev: string }[]>`select config_rev rev from threads where id = ${pinned}`;
      await apply({ "channels/opts/fast/channel.yaml": channel("fast", "{ ultracode: true }") });
      expect((await drop(env.ctx)).revisions).toBeGreaterThan(1);
      const left = await env.sql<{ id: string }[]>`select id from config_revisions where files::text ~ 'fastMode|ultracode'`;
      expect(left).toHaveLength(0);
      env.ctx.snapshots.clear();
      expect((await snapshotFor(env.ctx, rev)).channels.get("ch_opfast")!.run!.options).toEqual({});
      expect((await drop(env.ctx)).revisions).toBe(0);
    });
  }
});
