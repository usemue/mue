// Leads and work on Devin (ADR 0028): its adapter, and the loop on a real database, against a fake Devin that answers as the
// live one was measured to, with this repository's own `mue` as the agent's. Nothing here calls a vendor.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { sha256 } from "../src/domain/ids.ts";
import type { Problem } from "../src/domain/problem.ts";
import { droppedDevin } from "../src/domain/run-adapters.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { why } from "../src/server/ops.ts";
import { overrideRun } from "../src/server/override.ts";
import type { Session } from "../src/server/runners/adapter.ts";
import { dropDevin, dropRunners, dropWork, listRunners, newRunnerKey, redeemWake, switchRunner } from "../src/server/runners/admin.ts";
import { devin } from "../src/server/runners/devin.ts";
import { adapterFor, RunnerLoop, type MakeAdapter } from "../src/server/runners/loop.ts";
import { setSecret } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { adapterContract } from "./runner-contract.ts";
import { FakeDevin, type DevinSession } from "./support/fake-devin.ts";
import { FakeFactory } from "./support/fake-factory.ts";

const RUN = { model: "devin", effort: "default", runtime_mode: "full-access", mode: "fusion" };
const contractFake = new FakeDevin();
const at = (id: string) => contractFake.sessions.get(id)!;
adapterContract("devin", {
  run: RUN, adapter: devin({ key: "cog_good", base_url: contractFake.url, lag_ms: 1 }), refused: devin({ key: "cog_bad", base_url: contractFake.url, lag_ms: 1 }),
  says: (id, text) => contractFake.say(at(id), text), asks: (id, c) => contractFake.askFor(at(id), c), ends: (id) => contractFake.finish(at(id)),
  heard: (id) => contractFake.heard(at(id)), pause: () => contractFake.sleep(), close: () => contractFake.close(),
});

describe("the adapter", () => {
  const fake = new FakeDevin();
  const a = devin({ key: "cog_good", base_url: fake.url, lag_ms: 1 });
  const start = async (more: object = {}): Promise<Session & { on: DevinSession }> => {
    const s = (await a.start({ run: RUN, machine: null, text: "[Mue wake cl_a] go", mark: "cl_a", still: async () => true, ...more }))!;
    return { ...s, on: fake.sessions.get(s.ref.id)! };
  };
  const problem = (p: Promise<unknown>) => p.then(() => "none", (e: { problem?: string }) => e.problem ?? String(e));
  beforeEach(() => {
    fake.key = "cog_good";
    fake.readOnly = false;
    fake.faults = [];
    fake.sessions.clear();
  });
  afterAll(() => fake.close());

  test("a session is tagged as ours, with its mode, its secrets, its repository and a whole limit", async () => {
    const { on } = await start({ run: { ...RUN, environment: "acme/site" }, secrets: { MUE_RUNNER_KEY: "k-1" }, limit: 4 });
    expect(on.body).toEqual({ prompt: "[Mue wake cl_a] go", title: "Mue cl_a", tags: ["mue", "cl_a"], devin_mode: "fusion", repos: ["acme/site"], session_secrets: [{ key: "MUE_RUNNER_KEY", value: "k-1", sensitive: true }], max_acu_limit: 4 });
    expect(Object.keys((await start()).on.body)).toEqual(["prompt", "title", "tags", "devin_mode"]);
  });

  test("what it says is told once, though the last page has no cursor", async () => {
    let s: Session = await start();
    fake.say(at2(s), "Looking now.");
    fake.say(at2(s), "Done.");
    fake.finish(at2(s));
    const said: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await a.poll(s);
      said.push(...p.replies.map((r) => r.text));
      s = { ...s, state: JSON.parse(JSON.stringify(p.state)) };
    }
    expect(said).toEqual(["Looking now.", "Done."]);
  });
  const at2 = (s: Session) => fake.sessions.get(s.ref.id)!;

  test("a 403 is a session that is gone, a key that is refused, or one that may not do this", async () => {
    const s = await start();
    fake.readOnly = true;
    expect(await problem(a.send(s, "x"))).toBe("denied");
    expect(await problem(a.stop(s.ref))).toBe("denied");
    fake.readOnly = false;
    fake.sessions.delete(s.ref.id);
    for (const p of [() => a.poll(s), () => a.send(s, "x"), () => a.spent(s.ref)]) expect(await problem(p())).toBe("gone");
    fake.key = "cog_other";
    for (const p of [() => a.poll(s), () => a.send(s, "x"), () => a.stop(s.ref), () => a.check()]) expect(await problem(p())).toBe("refused");
  });

  test("a session that exited: a message makes a new one of it, a stop is no error, and a turn under way failed", async () => {
    const s = await start();
    at2(s).status = "exit";
    expect(await problem(a.send(s, "x"))).toBe("gone");
    expect(await problem(a.stop(s.ref))).toBe("none");
    expect(await a.poll(s)).toMatchObject({ run: "failed", detail: "its session was ended at Devin" });
  });

  test("why a session sleeps: idle is the turn's end, a limit or its account's credits are a failure", async () => {
    const s = await start();
    fake.say(at2(s), "Done.");
    const { state } = await a.poll(s);
    const told = async (detail: string) => {
      Object.assign(at2(s), { status: "suspended", detail });
      const p = await a.poll({ ref: s.ref, state });
      return [p.run, !!p.spent_out];
    };
    expect(await told("inactivity")).toEqual(["idle", false]);
    expect(await told("usage_limit_exceeded")).toEqual(["failed", false]);
    expect(await told("out_of_credits")).toEqual(["failed", true]);
    expect(await told("org_usage_limit_exceeded")).toEqual(["failed", true]);
  });

  test("a turn that ends without a word is over after a minute of polls, not at once", async () => {
    let s: Session = await start();
    at2(s).status = "running";
    at2(s).detail = "finished";
    const runs: string[] = [];
    for (let i = 0; i < 21; i++) {
      const p = await a.poll(s);
      runs.push(p.run);
      s = { ...s, state: p.state };
    }
    expect([runs.indexOf("idle"), runs.lastIndexOf("working")]).toEqual([20, 19]);
  });

  test("a message just sent: what it said before that does not end the new turn", async () => {
    let s: Session = await start();
    fake.say(at2(s), "First.");
    fake.finish(at2(s));
    const state = await a.send(s, "[Mue wake cl_b] and now");
    const mine = at2(s).messages.pop()!; // the list is behind
    Object.assign(at2(s), { status: "running", detail: "waiting_for_user" });
    s = { ...s, state };
    for (let i = 0; i < 3; i++) {
      const p = await a.poll(s);
      expect(p.run).toBe("working");
      s = { ...s, state: p.state };
    }
    at2(s).messages.push(mine);
    fake.say(at2(s), "Second.");
    s = { ...s, state: (await a.poll(s)).state };
    expect((await a.poll(s)).run).toBe("idle");
  });

  test("a start whose answer was lost is found by its tag, also while the list is behind; none is made up", async () => {
    fake.faults = [{ match: /POST \/sessions$/, lost: true, times: 1 }];
    expect(await problem(start())).toBe("busy");
    fake.behind = 2;
    expect((await a.find("[Mue wake cl_a]", { ref: null, state: {}, machine: null }))?.ref.id).toBe([...fake.sessions.keys()][0]!);
    expect(await a.find("cl_z", { ref: null, state: {}, machine: null })).toBeNull();
  });

  test("a mode its organization has not says which there are, and never what the session was to be given", async () => {
    const e = await start({ run: { ...RUN, mode: "lite" }, secrets: { MUE_RUNNER_KEY: "k-secret" } }).then(() => null, (x: Error & { problem: string }) => x);
    expect(e!.problem).toBe("bad");
    expect(e!.message).toContain("normal, fast, fusion, ultra");
    expect(e!.message).not.toContain("k-secret");
  });
});

let env: TestEnv;
let ada: Actor;
let dev: FakeDevin;
let fac: FakeFactory;
let loop: RunnerLoop;
let server: ReturnType<typeof Bun.serve>;
let home: string;
const make: MakeAdapter = (r, key) => (r.adapter === "devin" ? devin({ key, base_url: r.base_url, lag_ms: 1 }) : adapterFor(r, key));
const code = (p: Promise<unknown>) => p.then(() => "none", (e) => (e as Problem).code ?? String(e));
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "devin test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const agent = (h: string) => ({ [`people/members/${h}.yaml`]: `id: mb_d${h}\nname: ${h}\nkind: agent\nrole: member\n` });
const DEVIN = (extra = "  work: { capacity: 4, budget: { max: 5 } }\n") => `cloud:\n  adapter: devin\n  secret: devin-key\n  base_url: ${dev.url}\n  agents: [dee]\n  runs: [{ model: devin, modes: [fusion, normal, lite] }]\n  workspaces: [main]\n  environments: { site: acme/site, docs: acme/docs }\n  environment: site\n  runtime_mode: full-access\n${extra}`;
const FACTORY = () => `plant:\n  adapter: factory\n  secret: factory-key\n  base_url: ${fac.url}\n  agents: [fay]\n  runs: [{ model: gemini-4-neon, efforts: [medium] }]\n  workspaces: [main]\n  environments: { droid: env-1 }\n  runtime_mode: auto\n  work: { budget: { max: unlimited } }\n`;
const RUNNERS = (extra?: string) => ({ "ops/runners.yaml": DEVIN(extra) + FACTORY() });
const ON = "adapter: devin, workspace: main, model: devin";
const JOBS = (run = ON) => ({
  "channels/jobs/channel.yaml": `schema: 1\nid: ch_jobs\ntitle: jobs\nprocess:\n  prompt: prompt.md\n  run: { ${run} }\n  exits:\n    done: { kind: settle, summary: { required: true } }\n    question: { kind: wait, ask: { pattern: question, to: owner, default: hold } }\naccess:\n  grants: { read: [role:member], post: [role:member], work: [member:dee, member:fay] }\n`,
  "channels/jobs/prompt.md": "Do the job.\n",
});
const DESK = (run = ON) => ({ "channels/desk/channel.yaml": `schema: 1\nid: ch_desk\ntitle: Desk\nprocess:\n  run: { ${run} }\naccess:\n  grants:\n    read: [role:member]\n    post: [role:member]\n` });
const run = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await loop.tick();
    await loop.settle();
  }
};
let made: string[] = [];
const begun = async (title = "A job") => {
  const th = (await w.postRoot(env.ctx, ada, "jobs", { title, body: "Please." })).id;
  made.push(th);
  await run(3);
  return th;
};
const state = async (th: string) => (await w.getThread(env.sql, th)).state;
const claims = (th: string) => env.sql<{ id: string; status: string; end_reason: string | null; runtime_ref: { url: string } | null }[]>`select id, status, end_reason, runtime_ref from claims where thread_id = ${th} order by created_at, id`;
const session = async (th: string) => {
  const [r] = await env.sql<{ ref: { id: string } | null }[]>`select ref from runner_sessions where thread_id = ${th} order by created_at desc, id desc limit 1`;
  return dev.sessions.get(r!.ref!.id)!;
};
const summary = async (claim: string) => (await env.sql<{ summary: string }[]>`select summary from session_summaries where claim_id = ${claim}`)[0]?.summary;
const events = async (th: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th} and kind = 'event' order by created_at, id`).map((m) => m.body);
const posts = async (th: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th} and kind = 'post' and author_id <> ${ada.memberId} order by created_at, id`).map((m) => m.body);
/** `mue` as the agent on this session's computer runs it: a home of its own, the key the session was given, and nothing else of Mue's. */
const mue = async (s: DevinSession, line: string, key = dev.secret(s)) => {
  const p = Bun.spawn(["bash", "-c", line.replace(/\bmue /g, `bun ${import.meta.dir}/../src/cli/main.ts `)], {
    env: { PATH: process.env["PATH"]!, HOME: `${home}/${s.id}`, MUE_SERVER: `http://127.0.0.1:${server.port}`, MUE_RUNNER_KEY: key }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { ok: (await p.exited) === 0, out: out + err };
};
const REDEEM = /`(MUE_SERVER=\S+ mue redeem (cl_\w+)\.([\w-]+))`/;
/** The line that signs it in, its claim and its code, as the last message that had them says. */
const last = (s: DevinSession) => REDEEM.exec(dev.heard(s).findLast((t) => REDEEM.test(t))!)!;
const done = async (s: DevinSession, text = "That is all.", acus = 0.06) => {
  dev.say(s, text);
  dev.finish(s, acus);
  await run(5);
};
const exit = async (th: string, name: string, more: object = {}) => {
  const c = (await claims(th)).at(-1)!;
  return w.exitThread(env.ctx, { memberId: env.snap.byHandle.get("dee")!, sessionKind: "claim", claimId: c.id, claimChannel: "ch_jobs" }, th, { exit: name, ...more } as never);
};
const answer = async (th: string, text: string) => {
  const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and blocking and answered_at is null`;
  await w.answerAsk(env.ctx, ada, q!.id, text);
  await run(3);
};
let slugs = 0;
const project = async () => {
  const slug = `d${++slugs}`;
  await content.createProject(env.ctx, ada, { slug, title: slug, goal: "Help.", lead: "dee", lead_channel: "desk" });
  return { slug, th: (await env.sql<{ t: string }[]>`select lead_thread_id t from projects where slug = ${slug}`)[0]!.t };
};
const say = async (th: string, text: string) => {
  await w.reply(env.ctx, ada, th, text);
  await run(3);
};
const hurry = (th: string) => env.sql`update claims set ended_at = ended_at - interval '2 hours', created_at = created_at - interval '2 hours' where thread_id = ${th} and status = 'ended'`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  dev = new FakeDevin();
  fac = new FakeFactory();
  home = mkdtempSync(`${tmpdir()}/mue-runner-devin-`);
  server = Bun.serve({ port: 0, fetch: buildApp(env.ctx).fetch });
  (env.ctx as { publicUrl: string }).publicUrl = `http://127.0.0.1:${server.port}`;
  await merge({ ...agent("dee"), ...agent("fay"), ...JOBS(), ...DESK(), ...RUNNERS(), "secrets.yaml": "devin-key: { description: Devin }\nfactory-key: { description: Factory }\n" });
  await setSecret(env.ctx, ada, "devin-key", "cog_good");
  await setSecret(env.ctx, ada, "factory-key", "fk-good");
  loop = new RunnerLoop(env.ctx, make);
  await run();
});
beforeEach(async () => {
  for (const th of made) if (!["settled", "cancelled", "failed"].includes(await state(th))) await w.threadVerb(env.ctx, ada, th, "cancel");
  made = [];
  await env.sql`update projects set concluded_at = now() where concluded_at is null and repo = 'workspace'`;
  dev.faults = [];
  await merge({ ...JOBS(), ...DESK(), ...RUNNERS() });
  await run();
  await env.sql`delete from runner_spend`;
});
afterAll(async () => {
  loop.stop();
  await loop.settle();
  void server.stop(true);
  dev.close();
  fac.close();
  rmSync(home, { recursive: true, force: true });
  await env.close();
});

describe("configuration", () => {
  const refused = (files: Record<string, string>) => {
    try {
      compile("cf_x", { ...env.snap.files, ...files });
      return "";
    } catch (e) {
      return ((e as { invalid?: { message: string }[] }).invalid ?? []).map((i) => i.message).join("; ") || String(e);
    }
  };
  const runner = (from: string | RegExp, to: string) => ({ "ops/runners.yaml": DEVIN().replace(from, to) });
  test("a runner names its modes, gives full access, and needs no environment", () => {
    expect(env.snap.runners.get("cloud")).toMatchObject({ runs: [{ model: "devin", efforts: ["default"], modes: ["fusion", "normal", "lite"] }], environment: "acme/site" });
    expect(compile("cf_x", { ...env.snap.files, ...runner(/ {2}environments.*\n.*\n/, "") }).runners.get("cloud")).toMatchObject({ environment: "", environments: {} });
    expect(compile("cf_x", { ...env.snap.files, ...runner(", modes: [fusion, normal, lite]", "") }).runners.get("cloud")!.runs[0]!.modes).toEqual(["fusion"]);
    expect(refused(runner("runtime_mode: full-access", "runtime_mode: auto"))).toContain("Devin gives every session full access");
    expect(refused(runner("normal, lite", "turbo"))).toContain("not turbo");
    expect(refused(runner("modes: [fusion, normal, lite]", "modes: []"))).toContain("name at least one of");
    expect(refused(runner("model: devin", "model: opus"))).toContain("Devin has no models");
    expect(refused({ "ops/runners.yaml": FACTORY().replace("efforts: [medium]", "modes: [fusion]") })).toContain("modes are Devin's alone");
    expect(refused({ "ops/runners.yaml": DEVIN("  max_budget: 9\n").replace("[dee]", "[]"), "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]}own_agents: { kinds: [], policy: local_first, hosted: { runner: cloud, budget: { max: 5 } } }\n` })).toContain("does not run people's own agents");
  });
  test("a run names a mode and no model or effort of its own", () => {
    expect(refused(JOBS(`${ON}, options: { devin_mode: normal }, budget: { max: 3 }`))).toBe("");
    expect(refused(JOBS(`${ON}, options: { devin_mode: turbo }`))).toContain("options for adapter devin");
    expect(refused(JOBS(`${ON}, options: { fast: true }`))).toContain("options for adapter devin");
    expect(refused(JOBS("adapter: devin, workspace: main, model: opus"))).toContain("write model: devin");
    expect(refused(JOBS(`${ON}, effort: high`))).toContain("effort: adapter devin has none");
  });
});

describe("work", () => {
  test("runs in a session with a key of its own, signs in, and takes its exit; no token goes to Devin", async () => {
    const th = await begun("Fix the login"), s = await session(th), [c] = await claims(th);
    expect(c).toMatchObject({ status: "active", runtime_ref: { url: `https://app.devin.ai/sessions/${s.id}` } });
    expect(s.body).toMatchObject({ tags: ["mue", c!.id], devin_mode: "fusion", repos: ["acme/site"], max_acu_limit: 15 });
    const told = dev.heard(s)[0]!;
    for (const x of ["Fix the login", "Do the job.", "/cli/install.sh | sh", `mue claim ${th}`]) expect(told).toContain(x);
    expect((await mue(s, last(s)[1]!)).out).toContain(`mue is set up for claim ${c!.id}`);
    expect((await mue(s, `mue reply ${th} --body Halfway`)).ok).toBe(true);
    expect(await mue(s, `mue exit done --thread ${th} --summary Fixed`)).toMatchObject({ ok: true });
    await done(s, "All done here.", 0.61);
    expect([await state(th), s.status]).toEqual(["settled", "exit"]);
    expect(await summary(c!.id)).toBe("On runner cloud: 2 replies; it spent 0.61 ACUs (0.61 in the session).");
    expect((await env.sql`select 1 from messages where thread_id = ${th} and body like '%All done here%'`)).toHaveLength(0);
    // P1: nothing that Devin was given is a token of Mue's, and Mue keeps the session's key only as a hash.
    const hashes = new Set((await env.sql<{ token_hash: string }[]>`select token_hash from sessions union select token_hash from runner_keys`).map((x) => x.token_hash));
    for (const word of JSON.stringify([s.body, dev.heard(s)]).split(/[\s`'"=.\\]+/)) expect(hashes.has(sha256(word))).toBe(false);
    expect(dev.heard(s).join("\n")).not.toContain(dev.secret(s));
    expect(told).not.toContain("—");
    const stored = await env.sql<{ r: string }[]>`select row_to_json(x)::text r from runner_sessions x where thread_id = ${th}`;
    expect(stored[0]!.r).toContain(sha256(dev.secret(s)));
    expect(stored[0]!.r).not.toContain(dev.secret(s));
  });

  test("a question answered after Devin slept: the same session, the same key, a new code", async () => {
    const th = await begun(), s = await session(th);
    expect((await mue(s, last(s)[1]!)).ok).toBe(true);
    await exit(th, "question", { ask: { body: "Which colour?" } });
    await done(s, "I asked.", 0.2);
    dev.sleep();
    await run(2);
    expect([await state(th), s.detail]).toEqual(["waiting", "inactivity"]);
    await answer(th, "Blue");
    expect((await session(th)).id).toBe(s.id);
    const news = dev.heard(s).at(-1)!, [, c] = await claims(th);
    expect(news).toContain("Blue");
    expect(news).not.toContain("Do the job.");
    expect((await mue(s, last(s)[1]!)).out).toContain(`mue is set up for claim ${c!.id}`);
    await exit(th, "done", { summary: "Blue it is" });
    await done(s, "Done.", 0.06);
    expect(await summary(c!.id)).toContain("it spent 0.06 ACUs (0.26 in the session)");
  });

  test("a key opens its own session's claim, with the code, once, and nothing after the session", async () => {
    const [x, y] = [await begun("One"), await begun("Two")];
    const [sx, sy] = [await session(x), await session(y)], [, , cx, code_x] = last(sx);
    expect(await code(redeemWake(env.ctx, cx!, dev.secret(sy), code_x!))).toBe("not_found");
    expect(await code(redeemWake(env.ctx, cx!, "nonsense", code_x!))).toBe("unauthenticated");
    expect(await code(redeemWake(env.ctx, cx!, dev.secret(sx), null))).toBe("wrong_code");
    const [n] = await env.sql<{ body: string }[]>`select body from questions where thread_id = ${x} and body like '%without the code%'`;
    expect(n!.body).toContain("its Devin session's key");
    expect(n!.body).not.toContain("make a new key");
    expect(await code(redeemWake(env.ctx, cx!, dev.secret(sx), code_x!))).toBe("none");
    expect(await code(redeemWake(env.ctx, cx!, dev.secret(sx), code_x!))).toBe("already_redeemed");
    await w.threadVerb(env.ctx, ada, y, "cancel");
    await run(3);
    expect(sy.status).toBe("exit");
    expect(await code(redeemWake(env.ctx, last(sy)[2]!, dev.secret(sy), last(sy)[3]!))).toBe("unauthenticated");
    // A person has none to make or paste.
    expect(await code(newRunnerKey(env.ctx, ada, "cloud"))).toBe("session_keys");
    expect((await listRunners(env.ctx, ada)).runners.find((r) => r.name === "cloud")).toMatchObject({ session_keys: true, key: null, can: { key: false } });
  });

  test("a start whose answer was lost is not made twice, and its key is the one that works", async () => {
    dev.faults = [{ match: /POST \/sessions$/, lost: true, times: 1 }];
    const before = dev.sessions.size, th = await begun(), s = await session(th);
    expect(dev.sessions.size).toBe(before + 1);
    expect((await mue(s, last(s)[1]!)).ok).toBe(true);
  });

  test("a message during the run reaches it there", async () => {
    const th = await begun(), s = await session(th);
    s.detail = "working";
    await w.reply(env.ctx, ada, th, "Use blue");
    await run(2);
    expect(dev.heard(s).at(-1)).toContain("Use blue");
  });

  test("an approval that Devin waits for is said to be declined, and it goes on", async () => {
    const th = await begun(), s = await session(th);
    dev.askFor(s, "May I drop the table?");
    await run(4);
    expect(dev.heard(s).at(-1)).toContain("This was declined");
    expect(dev.heard(s).at(-1)).toContain("May I drop the table?");
    expect(dev.heard(s).filter((t) => t.includes("This was declined"))).toHaveLength(1);
    expect((await claims(th))[0]!.status).toBe("active");
  });

  test("an override names another of the runner's modes; one it has not waits, and why says so", async () => {
    await merge(JOBS("adapter: devin, workspace: main, model: devin, options: { devin_mode: normal }"));
    expect((await session(await begun())).body["devin_mode"]).toBe("normal");
    const th = (await w.postRoot(env.ctx, ada, "jobs", { title: "Fast", body: "x" })).id;
    made.push(th);
    expect(await code(overrideRun(env.ctx, ada, th, { options: { devin_mode: "ultra" } } as never))).not.toBe("none");
  });

  test("a step that asks for less access than Devin gives never goes there, and why says so", async () => {
    await merge(JOBS(`${ON}, runtime_mode: auto`));
    const th = await begun();
    expect(await state(th)).toBe("ready");
    expect(JSON.stringify(await why(env.ctx, ada, th))).toContain("asks for runtime_mode auto, and Devin gives every session full-access");
  });

  test("Factory's work beside it is as it was, with the key a person pastes", async () => {
    await merge(JOBS("adapter: factory, workspace: main, model: gemini-4-neon, effort: medium"));
    const th = await begun();
    const [r] = await env.sql<{ runner: string; key_hash: string | null; vendor_limit: number | null; run: object }[]>`select runner, key_hash, vendor_limit, run from runner_sessions where thread_id = ${th}`;
    expect(r).toEqual({ runner: "plant", key_hash: null, vendor_limit: null, run: { model: "gemini-4-neon", effort: "medium", runtime_mode: "auto" } });
    expect(JSON.stringify([...fac.sessions.values()].at(-1)!.messages)).not.toContain("install.sh");
    expect(await code(newRunnerKey(env.ctx, ada, "plant"))).toBe("none");
  });
});

describe("budgets in ACUs", () => {
  test("a claim is stopped at its budget, and its thread waits for its owner", async () => {
    await merge(JOBS(`${ON}, budget: { max: 2, warn_at: 1 }`));
    const th = await begun(), s = await session(th);
    expect(s.body["max_acu_limit"]).toBe(6);
    dev.spend(s, 1.25);
    await run(2);
    expect(dev.heard(s).at(-1)).toContain("1.25 of 2 ACUs");
    dev.spend(s, 0.8);
    await run(3);
    expect([await state(th), s.status, (await claims(th))[0]!.end_reason]).toEqual(["waiting", "exit", "budget_spent"]);
    expect(JSON.stringify(await env.sql`select body from questions where thread_id = ${th}`)).toContain("2.05 of 2 ACUs");
  });

  test("when Mue does not look, Devin's own limit stops it: it is not begun again unasked", async () => {
    const th = await begun(), s = await session(th);
    dev.spend(s, 20);
    expect([s.acus, s.detail]).toEqual([15, "usage_limit_exceeded"]);
    await run(3);
    expect([await state(th), (await claims(th)).length, (await claims(th))[0]!.end_reason]).toEqual(["waiting", 1, "budget_spent"]);
  });

  test("a session with too little left of Devin's limit is not gone on with: the next claim starts another, told everything", async () => {
    const th = await begun(), s = await session(th);
    for (const [acus, same] of [[4.5, true], [4.5, true], [4.5, false]] as const) {
      await exit(th, "question", { ask: { body: "?" } });
      await done(s, "Asked.", acus);
      await answer(th, "Go on");
      expect((await session(th)).id === s.id).toBe(same);
    }
    const next = await session(th);
    expect(dev.heard(next)[0]).toContain("Do the job.");
    expect(next.body["max_acu_limit"]).toBe(15);
    expect(dev.secret(next)).not.toBe(dev.secret(s));
    await run(2);
    expect(s.status).toBe("exit");
  });

  test("a lead's limit is what is left of its month, or of its runner's when that is less", async () => {
    await merge({ ...DESK(`${ON}, budget: { max: 10 }`), ...RUNNERS("  max_budget: 30\n") });
    const { th } = await project();
    await say(th, "Hello");
    const s = await session(th);
    expect(s.body["max_acu_limit"]).toBe(10);
    await done(s, "Hi.", 4.4);
    await say(th, "More");
    expect((await session(th)).id).toBe(s.id);
    await done(s, "Yes.", 0.2);
    // In a new month it may spend all of it again, which its session would not let it.
    await env.sql`update runner_spend set month = month - interval '1 month'`;
    await env.sql`insert into runner_spend (runner, thread_id, member_id, month, spent) values ('cloud', 'th_other', 'mb_ddee', date_trunc('month', now() at time zone 'utc')::date, 22.5)`;
    await say(th, "A new month");
    const next = await session(th);
    expect(next.id).not.toBe(s.id);
    expect(next.body["max_acu_limit"]).toBe(8);
  });

  test("an account without credits blocks the runner, and what ran there is not lost", async () => {
    const th = await begun(), s = await session(th);
    Object.assign(s, { status: "suspended", detail: "out_of_credits" });
    await run(2);
    expect((await listRunners(env.ctx, ada)).runners.find((r) => r.name === "cloud")).toMatchObject({ state: "blocked", error: "Devin stopped the session: out_of_credits" });
    expect([await state(th), (await claims(th)).length]).toEqual(["ready", 1]);
    await env.sql`update runners set retry_at = now(), checked_at = null where name = 'cloud'`;
    await run(4);
    expect([await state(th), (await session(th)).id === s.id]).toEqual(["claimed", false]);
  });
});

describe("a lead", () => {
  test("each line it writes is posted once, also after it slept, in one session; its page links there", async () => {
    const { slug, th } = await project();
    await say(th, "Hello");
    const s = await session(th);
    expect(dev.heard(s)[0]).toContain("## How a lead works");
    expect((await mue(s, last(s)[1]!)).out).toContain("mue is set up for wake");
    dev.say(s, "Running the check now.");
    await run(2);
    await done(s, "All is well.");
    await run(3);
    dev.sleep();
    await run(2);
    await say(th, "And now?");
    expect((await session(th)).id).toBe(s.id);
    expect(dev.heard(s).at(-1)).not.toContain("## How a lead works");
    await done(s, "Still well.");
    await run(3);
    expect(await posts(th)).toEqual(["Running the check now.", "All is well.", "Still well."]);
    expect((await claims(th)).map((c) => c.end_reason)).toEqual(["lead_idle", "lead_idle"]);
    expect((await content.getProject(env.ctx, ada, slug)).lead_runtime).toMatchObject({ reach: "online", open: { label: "Open in Devin", url: `https://app.devin.ai/sessions/${s.id}` } });
  });

  test("a session that is gone, or was ended at Devin, between two wakes: a new one, with the whole prompt", async () => {
    const { th } = await project();
    await say(th, "Hello");
    await done(await session(th), "Hi.");
    for (const lose of [(s: DevinSession) => void dev.sessions.delete(s.id), (s: DevinSession) => void (s.status = "exit")]) {
      const s = await session(th);
      lose(s);
      await say(th, "Still there?");
      const next = await session(th);
      expect(next.id).not.toBe(s.id);
      expect(dev.heard(next)[0]).toContain("## How a lead works");
      await done(next, "Yes.");
    }
    expect((await claims(th)).map((c) => c.end_reason)).toEqual(["lead_idle", "lead_idle", "lead_idle"]);
  });

  test("a mode that the organization has not, or the runner does not offer, is said on its page", async () => {
    await merge(DESK(`${ON}, options: { devin_mode: lite }`));
    const { slug, th } = await project();
    await say(th, "Hello");
    expect((await events(th)).at(-1)).toContain("devin_mode lite is not available");
    expect((await events(th)).join("\n")).not.toContain("[Mue wake");
    await merge(DESK(`${ON}, options: { devin_mode: ultra }`));
    await hurry(th);
    expect((await content.getProject(env.ctx, ada, slug)).lead_problem).toMatchObject({ code: "option_not_offered" });
    await merge(DESK(`${ON}, runtime_mode: auto`));
    expect((await content.getProject(env.ctx, ada, slug)).lead_problem).toMatchObject({ code: "runner_access" });
  });

  test("a stop ends its session and its key", async () => {
    const { th } = await project();
    await say(th, "Hello");
    const s = await session(th);
    await switchRunner(env.ctx, ada, "cloud", true);
    expect(await code(redeemWake(env.ctx, last(s)[2]!, dev.secret(s), last(s)[3]!))).toBe("runner_stopped");
    await run(3);
    expect(s.status).toBe("exit");
    await switchRunner(env.ctx, ada, "cloud", false);
  });
});

describe("going back", () => {
  const all = async () => (await env.sql<{ files: Record<string, string> }[]>`select files from config_revisions`).map((r) => r.files);
  const reload = async () => {
    env.ctx.snapshots.clear();
    env.snap = await active(env.ctx);
  };

  test("a base that Factory's and Devin's channels share keeps what is Factory's", () => {
    const base = "process:\n  run: { adapter: factory, model: gemini-4-neon, workspace: main, budget: { max: 5 }, environment: droid }\n", child = (r: string) => JOBS("X")["channels/jobs/channel.yaml"].replace("run: { X }", `run: ${r}`).replace("title: jobs", "title: jobs\nextends: ../_run.yaml");
    const files = { ...env.snap.files, "channels/_run.yaml": base, "channels/jobs/channel.yaml": child("{ adapter: devin, model: devin, options: { devin_mode: fusion } } # ours") };
    compile("cf_x", files);
    const out = { ...files, ...droppedDevin(files) };
    expect(out["channels/_run.yaml"]).toBe(base);
    expect(out["channels/jobs/channel.yaml"]).toContain("# ours");
    expect(Object.values(out).join("\n")).not.toMatch(/adapter: devin|devin_mode/);
    expect(compile("cf_x", out).channels.get("ch_jobs")!.run).toMatchObject({ adapter: "factory", model: "devin", budget: { max: 5 } });
    expect(droppedDevin(out)).toEqual({});
  });

  test("--devin ends what runs there and takes it out of every revision; Factory goes on", async () => {
    const { slug } = await project();
    await content.editProject(env.ctx, ada, slug, { set: { lead_run: { adapter: "devin", model: "devin" } } });
    expect(await code(dropDevin(env.ctx, make))).toBe("forbidden");
    expect(await code(dropWork(env.ctx))).toBe("forbidden");
    await content.editProject(env.ctx, ada, slug, { set: { lead_run: null } });
    const th = await begun(), s = await session(th);
    expect(await dropDevin(env.ctx, make)).toMatchObject({ left: [] });
    expect([await state(th), s.status]).toEqual(["ready", "exit"]);
    for (const files of await all()) {
      expect(Object.values(files).join("\n")).not.toMatch(/adapter: devin|devin_mode/);
      compile("cf_x", files);
    }
    await reload();
    expect([...env.snap.runners.keys()]).toEqual(["plant"]);
    expect(env.snap.runners.get("plant")!.work).not.toBeNull();
    expect(await env.sql`select 1 from runner_sessions where runner = 'cloud'`).toHaveLength(0);
    expect((await env.sql`select 1 from hosts where runner = 'plant' and pruned_at is null`)).toHaveLength(1);
  });

  test("--work and all of it take Devin out too, and name a session that could not be stopped", async () => {
    await merge({ ...JOBS(), ...RUNNERS() });
    await run();
    const s = await session(await begun());
    dev.faults = [{ match: /DELETE/, status: 500, times: 1 }];
    expect(await dropWork(env.ctx)).toMatchObject({ left: [`https://app.devin.ai/sessions/${s.id} (cloud)`] });
    for (const files of await all()) {
      expect(Object.values(files).join("\n")).not.toMatch(/adapter: devin| work: \{/);
      compile("cf_x", files);
    }
    await reload();
    await merge({ ...JOBS(), ...RUNNERS() });
    await dropRunners(env.ctx, make);
    for (const files of await all()) {
      expect(Object.values(files).join("\n")).not.toMatch(/adapter: (devin|factory)/);
      compile("cf_x", files);
    }
  });
});
