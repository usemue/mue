// Leads on cloud accounts (ADR 0028): the loop that drives them, against a fake Factory, on a real database. Nothing here
// calls a vendor.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { sha256 } from "../src/domain/ids.ts";
import type { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { why as whyThread } from "../src/server/ops.ts";
import { dropRunners, listRunners, newRunnerKey, redeemWake, switchRunner } from "../src/server/runners/admin.ts";
import { factory } from "../src/server/runners/factory.ts";
import { adapterFor, RunnerLoop } from "../src/server/runners/loop.ts";
import { reachability } from "../src/server/runners/state.ts";
import { deleteSecret, setSecret } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { connect } from "../src/server/db.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { adapterContract } from "./runner-contract.ts";
import { FakeFactory } from "./support/fake-factory.ts";

const contractFake = new FakeFactory();
const at = (id: string) => contractFake.sessions.get(id)!;
adapterContract("factory", {
  run: { model: "gemini-4-neon", effort: "medium", runtime_mode: "auto" },
  adapter: factory({ key: "fk-good", base_url: contractFake.url }), refused: factory({ key: "fk-bad", base_url: contractFake.url }),
  says: (id, text) => contractFake.say(at(id), text), asks: (id, c) => contractFake.askFor(at(id), c), ends: (id) => contractFake.finish(at(id)),
  heard: (id) => contractFake.heard(at(id)), pause: () => contractFake.pause(), close: () => contractFake.close(),
});

let env: TestEnv;
let ada: Actor;
let fac: FakeFactory;
let loop: RunnerLoop;
const id = (h: string) => env.snap.byHandle.get(h)!;
const refresh = async () => (env.snap = await active(env.ctx));
const code = (p: Promise<unknown>) => p.then(() => "none", (e) => (e as Problem).code ?? String(e));
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "runners test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  await refresh();
}
const agent = (h: string) => ({ [`people/members/${h}.yaml`]: `id: mb_r${h}\nname: ${h}\nkind: agent\nrole: member\n` });
const LANE = (mode = "auto", extra = "") => `schema: 1\nid: ch_desk\ntitle: Desk\nprocess:\n  run: { adapter: factory, workspace: main, model: gemini-4-neon, effort: medium, runtime_mode: ${mode} }\naccess:\n  grants:\n    read: [role:member]\n    post: [role:member]\n${extra}`;
const RUNNERS = (extra = "", agents = "sup, sal") => `cloud:\n  adapter: factory\n  secret: factory-key\n  base_url: ${fac.url}\n  agents: [${agents}]\n  runs: [{ model: gemini-4-neon, efforts: [medium] }]\n  workspaces: [main]\n  environments: { droid: env-1 }\n  runtime_mode: auto\n${extra}`;
const thread = async (slug: string) => (await env.sql<{ t: string }[]>`select lead_thread_id t from projects where slug = ${slug}`)[0]!.t;
/** Passes until nothing moves: each starts tasks, and what they save is the next one's. */
const run = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await loop.tick();
    await loop.settle();
  }
};
const say = async (slug: string, text: string) => w.reply(env.ctx, ada, await thread(slug), text);
const session = async (slug: string) => {
  const [r] = await env.sql<{ ref: { id: string } | null }[]>`select ref from runner_sessions where thread_id = ${await thread(slug)} and ended_at is null`;
  return r?.ref ? fac.sessions.get(r.ref.id)! : null;
};
/** The one-time code in the message that started the lead's wake. */
const codeFor = async (slug: string) => /mue redeem (cl_\w+)\.([\w-]+)`/.exec(fac.heard((await session(slug))!).at(-1)!)![2]!;
const wakeOf = async (slug: string) => (await env.sql<{ id: string; status: string; end_reason: string | null; runtime_ref: { url: string } | null; member_id: string }[]>`
  select id, status, end_reason, runtime_ref, member_id from claims where thread_id = ${await thread(slug)} and kind = 'lead' order by created_at desc, id desc limit 1`)[0]!;
const posts = async (slug: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${await thread(slug)} and kind = 'post' and author_id <> ${ada.memberId} order by created_at, id`).map((m) => m.body);
const notes = async (slug: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${await thread(slug)} and kind = 'event' order by created_at, id`).map((m) => m.body);
const answer = async (slug: string, text: string) => {
  const s = (await session(slug))!;
  fac.say(s, text);
  fac.finish(s);
  await run();
};
/** No pause after an unfinished wake: a test does not wait five minutes. */
const hurry = async (slug: string) => env.sql`update claims set ended_at = ended_at - interval '2 hours', created_at = created_at - interval '2 hours' where thread_id = ${await thread(slug)} and status = 'ended'`;
const stale = () => env.sql`update runners set checked_at = now() - interval '5 minutes'`;
const problem = async (slug: string) => (await content.getProject(env.ctx, ada, slug)).lead_problem;
let slugs = 0;
/** A project of its own, so no test reads another's wakes. */
const project = async (lead = "sup") => {
  const slug = `p${++slugs}`;
  await content.createProject(env.ctx, ada, { slug, title: slug, goal: "Help.", lead, lead_channel: "desk" });
  return slug;
};
let kept = 0;
/** The projects made since the last call are concluded: every pass looks at every open one, and later tests would be slower. */
const over = async () => {
  await env.sql`update projects set concluded_at = now() where slug = any(${Array.from({ length: slugs - kept }, (_, i) => `p${kept + i + 1}`)}) and concluded_at is null`;
  kept = slugs;
  await run(2);
};
/** Another server takes the loop over, once the lease of the one before has run out. */
const lapse = () => env.sql`update runner_lease set until = now()`;
const restart = async () => {
  await lapse();
  loop = new RunnerLoop(env.ctx);
};
const finishAll = async () => {
  for (const s of fac.live()) if (s.status === "running") { fac.say(s, "done"); fac.finish(s); }
  await run();
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  fac = new FakeFactory();
  await merge({
    ...agent("sup"), ...agent("sal"), ...agent("lap"), "people/members/bea.yaml": "id: mb_rbea\nname: Bea\nkind: human\nrole: member\n",
    "channels/desk/channel.yaml": LANE(), "secrets.yaml": "factory-key: { description: Factory }\n", "ops/runners.yaml": RUNNERS(),
  });
  await setSecret(env.ctx, ada, "factory-key", "fk-good");
  loop = new RunnerLoop(env.ctx);
  await run();
});
beforeEach(async () => {
  fac.faults = [];
  fac.slow = false;
  fac.broken = null;
});
afterAll(async () => {
  loop.stop();
  await loop.settle();
  fac.close();
  await env.close();
});

describe("configuration", () => {
  const refused = (text: string, more: Record<string, string> = {}) => {
    try {
      compile("cf_x", { ...env.snap.files, ...more, "ops/runners.yaml": text });
      return "";
    } catch (e) {
      return ((e as { invalid?: { message: string }[] }).invalid ?? []).map((i) => i.message).join("; ") || String(e);
    }
  };
  test("names an adapter this server runs, a secret, agents, one environment for leads and a ceiling", () => {
    const ok = RUNNERS();
    expect(refused(ok)).toBe("");
    expect(refused(ok.replace("adapter: factory", "adapter: t3code"))).toContain("not one this server runs itself (factory, devin)");
    expect(refused(ok.replace("secret: factory-key", "secret: nope"))).toContain("unknown secret 'nope'");
    expect(refused(ok.replace("[sup, sal]", "[ada]"))).toContain("'ada' is not an agent");
    expect(refused(ok.replace("[sup, sal]", "[bo]"), { "people/members/bo.yaml": "id: mb_bo\nname: b\nkind: agent\nrole: member\nown_agent_of: bea\n" })).toContain("own agent");
    expect(refused(`${ok}${ok.replace("cloud:", "other:")}`)).toContain("one runner runs an agent's leads");
    expect(refused(ok.replace("{ droid: env-1 }", "{ droid: env-1, big: env-2 }"))).toContain("say which of droid, big");
    expect(refused(ok.replace("{ droid: env-1 }", "{ droid: env-1, big: env-2 }\n  environment: big"))).toBe("");
    expect(refused(ok.replace("runtime_mode: auto", "runtime_mode: all"))).toContain("runtime_mode is one of");
    expect(refused(`${ok}  capacity: 0\n`)).toContain("capacity is a whole number");
    expect(refused(ok.replace("workspaces: [main]", "workspaces: [any]"))).toContain("'any' is not a workspace");
    for (const more of ["max_budget: 500000", "max_budget: unlimited", "capacity: 50", "capacity: unlimited"]) expect(refused(`${ok}  ${more}\n`)).toBe("");
    expect(refused(`${ok}  capacity: many\n`)).not.toBe("");
    for (const bad of ["0", "1.5", "-3"]) expect(refused(`${ok}  max_budget: ${bad}\n`)).toContain("max_budget is a whole number above 0");
    expect(refused(`${ok}  max_budget: { credits: 5 }\n`)).not.toBe("");
  });
});

describe("two leads", () => {
  let a: string, b: string;
  test("each wakes on a computer of its own, with its whole prompt, its access and no credential", async () => {
    [a, b] = [await project("sup"), await project("sal")];
    await say(a, "Hello Support");
    await say(b, "Hello Sales");
    await run();
    const [sa, sb] = [(await session(a))!, (await session(b))!];
    expect(sa.computer).not.toBe(sb.computer);
    expect(fac.computers.size).toBe(2);
    const wake = await wakeOf(a);
    const told = fac.heard(sa).at(-1)!;
    expect(told).toContain(`mue redeem ${wake.id}`);
    expect(told).toContain("Hello Support");
    expect(told).toContain("## How a lead works");
    // P1: only the wake's ID goes there. No session's token or its hash, and no key.
    for (const s of await env.sql<{ token_hash: string }[]>`select token_hash from sessions`) for (const word of told.split(/[\s`'"=]+/)) expect(sha256(word)).not.toBe(s.token_hash);
    expect(told).not.toContain("fk-good");
    expect(told).not.toContain("—");
    expect(sa.settings).toMatchObject({ model: "gemini-4-neon", reasoningEffort: "medium", autonomyLevel: "medium", tags: [{ name: "mue", metadata: { wake: wake.id } }] });
    expect(wake).toMatchObject({ status: "active", runtime_ref: { kind: "factory", id: sa.id, url: `https://app.factory.ai/sessions/${sa.id}` } });
  });

  test("a reply is posted as the agent, in its wake, once; the wake ends when the turn is over", async () => {
    await answer(a, "Hello, Ada.");
    await run();
    expect(await posts(a)).toEqual(["Hello, Ada."]);
    const wake = await wakeOf(a);
    expect(wake).toMatchObject({ status: "ended", end_reason: "lead_idle" });
    const [m] = await env.sql`select author_id, claim_id from messages where thread_id = ${await thread(a)} and body = 'Hello, Ada.'`;
    expect(m).toMatchObject({ author_id: id("sup"), claim_id: wake.id });
    const [s] = await env.sql<{ summary: string }[]>`select summary from session_summaries where claim_id = ${wake.id}`;
    expect(s!.summary).toBe("On runner cloud: 1 reply; it spent 5000 Factory credits (5000 in the session).");
    expect(await posts(b)).toEqual([]);
  });

  test("the next message goes on in the same session, only what is new, also after a pause", async () => {
    const before = (await session(a))!;
    fac.pause();
    await stale();
    await run(1);
    expect((await content.getProject(env.ctx, ada, a)).lead_runtime).toEqual({ runner: "cloud", reach: "resumable", text: "@sup is paused. It wakes in a few seconds when you write.", open: { label: "Open in Factory", url: `https://app.factory.ai/sessions/${before.id}` }, budget: null });
    await say(a, "And now?");
    await run();
    expect((await session(a))!.id).toBe(before.id);
    const told = fac.heard(before).at(-1)!;
    expect(told).toContain("And now?");
    expect(told).toContain(`mue redeem ${(await wakeOf(a)).id}`);
    expect(told).not.toContain("## How a lead works");
    expect((await content.getProject(env.ctx, ada, a)).lead_runtime!.reach).toBe("online");
  });

  test("a message during the turn reaches it there, once", async () => {
    await say(a, "One more thing");
    await run();
    const s = (await session(a))!;
    expect(fac.heard(s).filter((t) => t.includes("One more thing"))).toHaveLength(1);
    await answer(a, "Both done.");
    expect((await posts(a)).at(-1)).toBe("Both done.");
    expect((await wakeOf(a)).end_reason).toBe("lead_idle");
    await say(a, "thanks");
    await run();
    expect(fac.heard(s).at(-1)).not.toContain("One more thing");
    await finishAll();
  });

  test("a session or a computer that is gone: a new one, with the whole prompt", async () => {
    const old = (await session(a))!;
    fac.sessions.delete(old.id);
    await say(a, "Still with me?");
    await run();
    const next = (await session(a))!;
    expect(next.id).not.toBe(old.id);
    expect(next.computer).toBe(old.computer);
    expect(fac.heard(next)).toEqual([expect.any(String), expect.stringContaining("## How a lead works")]);
    await finishAll();
    fac.computers.delete(next.computer);
    await stale();
    await run(1);
    expect((await content.getProject(env.ctx, ada, a)).lead_runtime).toMatchObject({ reach: "gone" });
    await say(a, "And now?");
    await run(6);
    const third = (await session(a))!;
    expect(third.computer).not.toBe(next.computer);
    expect(fac.heard(third).at(-1)).toContain("## How a lead works");
    await finishAll();
  });
});

describe("what goes wrong", () => {
  test("a refused key blocks the runner: shown, told once, nothing faked, and over when the key is good", async () => {
    fac.key = "fk-other";
    await stale();
    await run(2);
    const p = await project();
    await say(p, "Anyone?");
    await run(2);
    expect(await problem(p)).toEqual({ code: "runner_blocked", text: "@sup cannot start: Factory refused the key. Your messages wait. An administrator can replace the key." });
    expect(await env.sql`select 1 from claims where thread_id = ${await thread(p)}`).toHaveLength(0);
    const asks = () => env.sql<{ body: string; answered_at: Date | null }[]>`select body, answered_at from questions where body like 'Runner cloud is blocked%'`;
    await stale();
    await run(2);
    expect(await asks()).toHaveLength(1);
    expect((await asks())[0]!.body).not.toContain("fk-good");
    const [h] = await env.sql<{ last_seen_at: Date }[]>`select last_seen_at from hosts where runner = 'cloud' limit 1`;
    const [r] = await env.sql<{ ok_at: Date; checked_at: Date }[]>`select ok_at, checked_at from runners`;
    // P2: heard from when the vendor last took the key, not when the loop last looked.
    expect(h!.last_seen_at.getTime()).toBeLessThan(r!.checked_at.getTime());
    expect((await listRunners(env.ctx, ada)).runners[0]).toMatchObject({ state: "blocked", why: "Factory refused the key. An administrator can replace the key." });
    fac.key = "fk-good";
    await stale();
    await run(4);
    expect(await problem(p)).toBeNull();
    expect((await asks())[0]!.answered_at).not.toBeNull();
    expect(fac.heard((await session(p))!).at(-1)).toContain("Anyone?");
    await finishAll();
  });

  test("an account out of credits in the middle of a turn: the wake waits, and goes on", async () => {
    const p = await project();
    await say(p, "Go");
    await run();
    fac.faults = [{ match: /GET \/sessions\/[^/]+$/, status: 402, times: 1 }];
    await run(2);
    expect((await problem(p))!.text).toContain("the Factory account has no credits left");
    expect((await wakeOf(p)).status).toBe("active");
    // A check spends nothing, so it lifts nothing before its time.
    await run(2);
    expect(await problem(p)).not.toBeNull();
    await env.sql`update runners set retry_at = now(), checked_at = now() - interval '31 minutes'`;
    await answer(p, "Back.");
    expect(await posts(p)).toEqual(["Back."]);
    expect(await problem(p)).toBeNull();
  });

  test("a call that hangs holds up no other lead, and no lease", async () => {
    const [p, q] = [await project("sup"), await project("sal")];
    await say(p, "slow");
    await run();
    fac.faults = [{ match: new RegExp(`GET /sessions/${(await session(p))!.id}$`), hang: true, times: 1 }];
    await loop.tick();
    await Bun.sleep(50);
    await env.sql`update claims set lease_until = now() + interval '1 minute' where thread_id = ${await thread(p)} and status = 'active'`;
    await say(q, "quick");
    for (let i = 0; i < 6; i++) { await loop.tick(); await Bun.sleep(60); }
    const s = (await session(q))!;
    fac.say(s, "here");
    fac.finish(s);
    for (let i = 0; i < 4; i++) { await loop.tick(); await Bun.sleep(60); }
    expect(await posts(q)).toEqual(["here"]);
    const [c] = await env.sql<{ ok: boolean }[]>`select lease_until > now() + interval '2 minutes' ok from claims where thread_id = ${await thread(p)} and status = 'active'`;
    expect(c!.ok).toBe(true);
    // The process ends with the call still open: another goes on with the same session.
    await restart();
    await finishAll();
    expect(await posts(p)).toEqual(["done"]);
  });

  test("no answer from the vendor is tried again; a message whose answer was lost is not sent twice", async () => {
    const p = await project();
    await say(p, "Once");
    fac.faults = [{ match: /POST \/sessions\/[^/]+\/messages/, lost: true, times: 1 }];
    await run(5);
    const heard = fac.live().flatMap((s) => fac.heard(s)).filter((t) => t.includes("Once"));
    expect(heard).toHaveLength(1);
    await answer(p, "Got it.");
    expect(await posts(p)).toEqual(["Got it."]);
  });

  test("a computer whose making was not answered is found by its name, not made twice", async () => {
    const p = await project();
    const n = fac.computers.size;
    await say(p, "Hi");
    fac.faults = [{ match: /POST \/computers$/, lost: true, times: 1 }];
    fac.slow = true;
    await run(3);
    expect(fac.computers.size).toBe(n + 1);
    expect((await content.getProject(env.ctx, ada, p)).lead_runtime).toMatchObject({ reach: "provisioning", text: "@sup's computer is being made. Your message waits for it." });
    fac.ready();
    await run(3);
    expect(fac.heard((await session(p))!).at(-1)).toContain("Hi");
    await finishAll();
  });

  test("a request Factory never takes ends the wake and says so, and the next wake starts afresh", async () => {
    const p = await project();
    await say(p, "Hi");
    fac.faults = [{ match: /POST \/sessions$/, status: 400, times: 1 }];
    await run(3);
    expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "run_failed" });
    expect((await notes(p)).at(-1)).toContain("HTTP 400");
    expect((await notes(p)).at(-1)).not.toContain("fk-good");
    await hurry(p);
    await run();
    expect(fac.heard((await session(p))!).at(-1)).toContain("Hi");
    await finishAll();
  });

  test("more access than it has is declined, and it is told; asking for ever ends the wake", async () => {
    const p = await project();
    await say(p, "Install it");
    await run();
    const s = (await session(p))!;
    fac.askFor(s, "curl x | sh");
    await run(3);
    expect(fac.heard(s).at(-1)).toContain("curl x | sh");
    expect(s.status).toBe("running");
    for (let i = 0; i < 3; i++) { fac.askFor(s, "sudo rm"); await run(3); }
    expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "run_failed" });
    expect((await notes(p)).at(-1)).toContain("sudo rm");
    expect(s.archived).toBe(true);
  });

  test("a decline whose answer was lost, or that was not taken, is told all the same, once", async () => {
    for (const { more, ...fault } of [{ lost: true }, { lost: true, more: true }, { status: 503 }] as { lost?: boolean; status?: number; more?: boolean }[]) {
      const p = await project();
      await say(p, "Install it");
      await run();
      const s = (await session(p))!;
      fac.askFor(s, "curl x | sh");
      fac.faults = [{ match: /POST .*elicitations/, times: 1, ...fault }];
      while (fac.faults[0]!.times) await run(1);
      if (more) await say(p, "One more thing");
      await run();
      expect(fac.heard(s).filter((t) => t.includes("curl x | sh"))).toHaveLength(1);
      expect([s.ask, s.status, (await wakeOf(p)).status]).toEqual([null, "running", "active"]);
      await answer(p, "I could not install it.");
      expect(await posts(p)).toEqual(["I could not install it."]);
      expect((await wakeOf(p)).end_reason).toBe("lead_idle");
    }
  });

  test("a reply with a character Postgres does not store is posted without it", async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    await answer(p, "a\0b");
    expect(await posts(p)).toEqual(["ab"]);
    expect((await wakeOf(p)).end_reason).toBe("lead_idle");
  });

  test("another model than was asked for is said once", async () => {
    const p = await project();
    await say(p, "Who are you?");
    await run();
    const s = (await session(p))!;
    fac.say(s, "a", "cheap-1");
    await run(1);
    fac.say(s, "b", "cheap-1");
    fac.finish(s);
    await run();
    expect((await notes(p)).filter((n) => n.includes("but cheap-1 wrote"))).toHaveLength(1);
  });
});

describe("a turn's 60 minutes", () => {
  afterEach(over);
  const ago = async (p: string, min: number) => env.sql`
    update runner_sessions set turn_at = turn_at - ${min} * interval '1 minute', stepped_at = stepped_at - ${min} * interval '1 minute' where thread_id = ${await thread(p)} and ended_at is null`;
  const due = () => env.sql`update runners set retry_at = now(), checked_at = now() - interval '31 minutes'`;
  const reason = async () => (await env.sql<{ blocked: string | null }[]>`select blocked from runners`)[0]!.blocked;
  /** Three hours in which no step of `p`'s wake runs, each way. */
  const gaps: Record<string, (p: string, meanwhile: () => void) => Promise<void>> = {
    "a refused key": async (p, meanwhile) => {
      fac.key = "fk-other";
      await stale();
      await run(2);
      expect(await reason()).toBe("key_refused");
      meanwhile();
      await ago(p, 180);
      fac.key = "fk-good";
      await stale();
    },
    "a key that is not set": async (p, meanwhile) => {
      await deleteSecret(env.ctx, ada, "factory-key");
      await run(1);
      expect(await reason()).toBe("key_missing");
      meanwhile();
      await ago(p, 180);
      // Its lease is kept.
      await env.sql`update claims set lease_until = now() + interval '1 second' where id = ${(await wakeOf(p)).id}`;
      await run(1);
      expect((await env.sql`select 1 from claims where id = ${(await wakeOf(p)).id} and lease_until > now() + interval '2 minutes'`)).toHaveLength(1);
      await setSecret(env.ctx, ada, "factory-key", "fk-good");
    },
    "no credits, tried every half hour": async (p, meanwhile) => {
      for (let i = 0; i < 6; i++) {
        fac.faults = [{ match: /GET \/(sessions|computers)\/[^/]+$/, status: 402, times: Infinity }];
        while ((await reason()) !== "no_credits") await run(1);
        fac.faults = [];
        if (!i) meanwhile();
        await ago(p, 30);
        await due();
        await run(1);
        expect(await reason()).toBeNull();
      }
    },
    "no server": async (p, meanwhile) => {
      meanwhile();
      await ago(p, 180);
      await env.sql`update claims set lease_until = lease_until - interval '3 hours' where id = ${(await wakeOf(p)).id}`;
      await w.sweep(env.ctx);
      await restart();
    },
  };

  test("end the wake, also when no step fails", async () => {
    const p = await project();
    await say(p, "Go");
    await run();
    await env.sql`update runner_sessions set turn_at = now() - interval '59 minutes' where thread_id = ${await thread(p)}`;
    await run(1);
    expect((await wakeOf(p)).status).toBe("active");
    await env.sql`update runner_sessions set turn_at = now() - interval '61 minutes' where thread_id = ${await thread(p)}`;
    await run();
    expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "run_failed" });
    expect((await notes(p)).at(-1)).toContain("more than 60 minutes");
  });

  for (const [how, gap] of Object.entries(gaps)) {
    test(`leave out three hours of ${how}: a turn that finished, one that goes on, and a message not given yet`, async () => {
      const goesOn = async (p: string, id: string, wake: string, text: string) => {
        expect(await wakeOf(p)).toMatchObject({ id: wake, status: "active" });
        expect((await session(p))!.id).toBe(id);
        await answer(p, text);
      };
      const once = async (p: string, id: string, wake: string, said: string[]) => {
        expect(await posts(p)).toEqual(said);
        expect(await notes(p)).toEqual([]);
        expect(await wakeOf(p)).toMatchObject({ id: wake, end_reason: "lead_idle" });
        expect((await session(p))!.id).toBe(id);
      };
      const start = async () => {
        const p = await project();
        await say(p, "Go");
        await run();
        return { p, s: (await session(p))!, wake: (await wakeOf(p)).id };
      };

      const done = await start();
      await gap(done.p, () => { fac.say(done.s, "I did the thing."); fac.finish(done.s); });
      await run(6);
      await once(done.p, done.s.id, done.wake, ["I did the thing."]);

      const busy = await start();
      await gap(busy.p, () => {});
      await run(4);
      await goesOn(busy.p, busy.s.id, busy.wake, "Still here.");
      await once(busy.p, busy.s.id, busy.wake, ["Still here."]);

      const { p, s } = await start();
      await answer(p, "Hello.");
      Object.assign(fac.computers.get(s.computer)!, { status: "provisioning", providerStatus: null });
      await say(p, "And now?");
      await run(2);
      const { id: wake } = await wakeOf(p);
      await gap(p, () => {});
      await run(3);
      expect(fac.heard(s).at(-1)).not.toContain("And now?");
      expect(await wakeOf(p)).toMatchObject({ id: wake, status: "active" });
      fac.ready();
      await run(2);
      expect(fac.heard(s).filter((t) => t.includes("And now?"))).toHaveLength(1);
      await goesOn(p, s.id, wake, "Now.");
      await once(p, s.id, wake, ["Hello.", "Now."]);
    });
  }
});

describe("a message in the middle of a wake", () => {
  const more = "One more thing";
  const told = async (p: string) => fac.heard((await session(p))!).filter((t) => t.includes(more)).length;
  /** A project whose lead is awake, and the path its session's messages go to. */
  const awake = async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    return { p, to: new RegExp(`POST /sessions/${(await session(p))!.id}/messages`) };
  };
  const once = async (p: string) => {
    await run(5);
    expect(await told(p)).toBe(1);
    await answer(p, "Both done.");
    expect([(await posts(p)).at(-1), (await wakeOf(p)).end_reason]).toEqual(["Both done.", "lead_idle"]);
    expect(await told(p)).toBe(1);
  };

  test("reaches it once after a 503, and after an answer that was lost", async () => {
    for (const fault of [{ status: 503 }, { lost: true }]) {
      const { p, to } = await awake();
      await say(p, more);
      fac.faults = [{ match: to, times: 1, ...fault }];
      await run(1);
      expect(fac.faults[0]!.times).toBe(0);
      await once(p);
    }
  });

  test("reaches it once when its computer is not running yet", async () => {
    const { p } = await awake();
    const pc = fac.computers.get((await session(p))!.computer)!;
    Object.assign(pc, { status: "provisioning", providerStatus: null });
    await say(p, more);
    await run(3);
    expect(await told(p)).toBe(0);
    fac.ready();
    await once(p);
  });

  test("reaches it once from a task that starts with the list of before it was given", async () => {
    const { p } = await awake();
    await say(p, more);
    const step = (loop as any).step.bind(loop);
    let old: unknown[] = [];
    (loop as any).step = (...a: unknown[]) => {
      if ((a[5] as unknown[]).length) old = a[5] as unknown[];
      return step(...a.slice(0, 5), old);
    };
    try {
      await once(p);
      expect(old).toHaveLength(1);
    } finally {
      delete (loop as any).step;
    }
  });

  test("what the lead said before one whose answer was lost is posted too, each once", async () => {
    const { p, to } = await awake();
    const s = (await session(p))!;
    await say(p, more);
    fac.say(s, "Early.");
    fac.faults = [{ match: to, lost: true, times: 1 }];
    await run(3);
    await answer(p, "Final.");
    expect(await posts(p)).toEqual(["Early.", "Final."]);
  });
});

describe("a computer that does not start", () => {
  const row = async (p: string) => (await env.sql<{ machine_id: string | null; state: string; failures: number }[]>`select machine_id, state, failures from runner_machines where thread_id = ${await thread(p)}`)[0]!;
  const made = () => fac.calls.filter((c) => c === "POST /computers").length;

  test("is deleted, and the second ends the wake with the reason; a later wake tries one, and a good one clears it", async () => {
    for (const how of ["error", "failed"] as const) {
      const p = await project(), kept = fac.computers.size, n = made();
      fac.broken = how;
      await say(p, "Hi");
      await run(20);
      expect(made() - n).toBe(2);
      expect(fac.computers.size).toBe(kept);
      expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "run_failed" });
      expect((await notes(p)).at(-1)).toContain("the last 2 computers Factory made for it did not start");
      expect(await row(p)).toMatchObject({ machine_id: null, state: "failed" });
      expect((await content.getProject(env.ctx, ada, p)).lead_runtime).toMatchObject({ reach: "failed", text: "@sup's computer did not start. Its next wake makes another." });
      await hurry(p);
      await run(10);
      expect([made() - n, fac.computers.size]).toEqual([3, kept]);
      fac.broken = null;
      await hurry(p);
      await run();
      expect(fac.heard((await session(p))!).at(-1)).toContain("Hi");
      expect(await row(p)).toMatchObject({ state: "running", failures: 0 });
      await finishAll();
    }
  });

  /** The minute after which a vendor is asked again is over. */
  const later = () => { for (const k of (loop as any).again.keys()) (loop as any).again.set(k, 1); };
  const deletes = () => fac.calls.filter((c) => c.startsWith("DELETE /computers/")).length;

  test("one the vendor does not delete stays known and is asked for again a minute on, and no other is made meanwhile", async () => {
    const p = await project(), kept = fac.computers.size, n = made(), d = deletes();
    fac.broken = "error";
    fac.faults = [{ match: /DELETE \/computers/, status: 500, times: 1 }];
    await say(p, "Hi");
    await run(5);
    expect([made() - n, deletes() - d, fac.computers.size]).toEqual([1, 1, kept + 1]);
    expect(fac.computers.has((await row(p)).machine_id!)).toBe(true);
    fac.broken = null;
    later();
    await run(5);
    expect([made() - n, fac.computers.size]).toEqual([2, kept + 1]);
    expect(fac.heard((await session(p))!).at(-1)).toContain("Hi");
    await finishAll();
  });

  test("one the vendor does not delete twice ends the wake with the reason, and the next wake goes on from there", async () => {
    const p = await project(), kept = fac.computers.size, d = deletes();
    fac.broken = "error";
    fac.faults = [{ match: /DELETE \/computers/, status: 500, times: 2 }];
    await say(p, "Hi");
    await run(5);
    expect((await wakeOf(p)).status).toBe("active");
    later();
    await run(5);
    expect(deletes() - d).toBe(2);
    expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "run_failed" });
    expect((await notes(p)).at(-1)).toContain("Factory does not delete it (DELETE /computers/");
    fac.broken = null;
    await hurry(p);
    await run(6);
    expect(fac.computers.size).toBe(kept + 1);
    expect(fac.heard((await session(p))!).at(-1)).toContain("Hi");
    await finishAll();
  });

  test("one that cannot be made ends the wake with the call that failed, not with a session it never had", async () => {
    const p = await project();
    fac.faults = [{ match: /POST \/computers$/, status: 404, times: 1 }];
    await say(p, "Hi");
    await run(3);
    expect((await notes(p)).at(-1)).toContain("POST /computers: HTTP 404");
    expect((await notes(p)).at(-1)).not.toContain("session is gone");
    await hurry(p);
    await run();
    await finishAll();
  });
});

describe("a wake that ends while the vendor is asked", () => {
  const SECRET = () => LANE("auto", "  sensitive: true\nops:\n  agents: [sup, sal]\n");
  const ends = {
    "Stop on the runner": { reason: "runner_stopped", end: () => switchRunner(env.ctx, ada, "cloud", true), back: () => switchRunner(env.ctx, ada, "cloud", false) },
    "a channel that turned sensitive": { reason: "lead_revoked", end: () => merge({ "channels/desk/channel.yaml": SECRET() }), back: () => merge({ "channels/desk/channel.yaml": LANE() }) },
  };
  /** Pass until a call that matches waits at the vendor; `go` lets it through. */
  const hold = async (match: RegExp) => {
    let open = () => {};
    const n = fac.calls.length;
    fac.faults = [{ match, held: new Promise<void>((done) => (open = done)), times: 99 }];
    for (let i = 0; !fac.calls.slice(n).some((c) => match.test(c)); i++) {
      if (i > 100) throw new Error(`no call ${match}`);
      await loop.tick();
      await Bun.sleep(20);
    }
    return async () => {
      fac.faults = [];
      open();
      await loop.settle();
    };
  };
  const on = async (p: string) => {
    const [m] = await env.sql<{ machine_id: string }[]>`select machine_id from runner_machines where thread_id = ${await thread(p)}`;
    return [...fac.sessions.values()].filter((s) => s.computer === m!.machine_id);
  };
  const open = async (p: string) => env.sql`select 1 from runner_sessions where thread_id = ${await thread(p)} and end_reason is distinct from 'stopped'`;
  /** Its messages wait, and the next wake answers them in one session. */
  const again = async (p: string) => {
    await hurry(p);
    await run(6);
    const live = (await on(p)).filter((s) => !s.archived);
    expect(live).toHaveLength(1);
    expect(live[0]!.id).toBe((await session(p))!.id);
    expect(fac.heard(live[0]!).at(-1)).toContain("Private words");
    await finishAll();
  };

  const calls = {
    "the computer being made": [/POST \/computers$/, false],
    "the look at the computer": [/GET \/computers\/pc-/, false],
    "the session being made": [/POST \/sessions$/, true],
    "the prompt being given": [/POST \/sessions\/[^/]+\/messages$/, true],
  } as const;
  for (const [how, { reason, end, back }] of Object.entries(ends)) {
    for (const [call, [match, sent]] of Object.entries(calls)) {
      test(`${how}, during ${call}: no session is left running, and nothing goes out after it`, async () => {
        const p = await project();
        await say(p, "Private words");
        const go = await hold(match);
        await end();
        await loop.tick();
        expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: reason });
        await go();
        const made = await on(p);
        expect(made).toHaveLength(sent ? 1 : 0);
        for (const s of made) expect(s).toMatchObject({ archived: true, status: "idle" });
        // Only a prompt already on its way arrives.
        expect(made.flatMap((s) => fac.heard(s)).filter((t) => t.includes("Private words"))).toHaveLength(call === "the prompt being given" ? 1 : 0);
        await run(2);
        expect(await open(p)).toHaveLength(0);
        await back();
        await again(p);
      });
    }

    test(`${how}, while a paused computer is looked at: it is not woken, and its session is told nothing`, async () => {
      const p = await project();
      await say(p, "Hi");
      await run();
      await finishAll();
      const s = (await session(p))!, n = fac.heard(s).length;
      fac.pause();
      await say(p, "Private words");
      const go = await hold(new RegExp(`GET /computers/${s.computer}$`));
      await end();
      await loop.tick();
      await go();
      expect(fac.computers.get(s.computer)!.providerStatus).toBe("paused");
      expect(fac.heard(s)).toHaveLength(n);
      await run(2);
      expect(s.archived).toBe(true);
      await back();
      await again(p);
    });
  }

  test("started again before the vendor answered: the first session is stopped, and the second runs alone", async () => {
    const p = await project();
    await say(p, "Private words");
    const go = await hold(calls["the prompt being given"][0]);
    await ends["Stop on the runner"].end();
    await loop.tick();
    await ends["Stop on the runner"].back();
    await loop.tick();
    await Bun.sleep(50); // the runner's check
    await loop.tick();
    expect((await wakeOf(p)).status).not.toBe("ended");
    await loop.tick();
    await go();
    await again(p);
    expect(await on(p)).toHaveLength(2);
  });

  test("a stop that fails is tried again, also by the next server", async () => {
    for (const next of [false, true]) {
      const p = await project();
      await say(p, "Private words");
      const go = await hold(calls["the prompt being given"][0]);
      await ends["Stop on the runner"].end();
      await loop.tick();
      const letGo = go();
      fac.faults = [{ match: /PATCH \/sessions/, status: 500, times: 1 }];
      await letGo;
      expect((await on(p)).map((s) => s.archived)).toEqual([false]);
      if (next) await restart();
      await run(1);
      expect((await on(p)).map((s) => s.archived)).toEqual([true]);
      expect(await open(p)).toHaveLength(0);
      await ends["Stop on the runner"].back();
      await again(p);
    }
  });

  test("a start whose answer was lost: the session is found by its wake, and stopped", async () => {
    const p = await project();
    await say(p, "Private words");
    fac.faults = [{ match: /POST \/sessions\/[^/]+\/messages$/, lost: true, times: 1 }];
    while (fac.faults[0]!.times) await run(1);
    expect((await on(p)).map((s) => s.status)).toEqual(["running"]);
    await ends["Stop on the runner"].end();
    await run(2);
    expect(await on(p)).toMatchObject([{ archived: true, status: "idle" }]);
    expect(await open(p)).toHaveLength(0);
    await ends["Stop on the runner"].back();
    await again(p);
  });

  test("what the lead said is not posted for a wake that ended while it was read", async () => {
    const p = await project();
    await say(p, "Private words");
    await run();
    const s = (await session(p))!;
    fac.say(s, "Too late.");
    const go = await hold(new RegExp(`GET /sessions/${s.id}/messages$`));
    await ends["Stop on the runner"].end();
    await loop.tick();
    await go();
    await run(2);
    expect(await posts(p)).toEqual([]);
    expect(s.archived).toBe(true);
    await ends["Stop on the runner"].back();
    await again(p);
  });
});

describe("one node runs the loop", () => {
  const lease = async () => (await env.sql<{ holder: string; until: Date }[]>`select holder, until from runner_lease`)[0]!;

  test("losing its database connections between two passes stops neither the server nor the loop, which keeps its lease", async () => {
    const { host, port, database } = env.sql.options as unknown as { host: string[]; port: number[]; database: string };
    const app = "mue-runners-test";
    const sql = connect({ host: host[0]!, port: port[0]!, database, max: 4 }, undefined, app);
    const mine = new RunnerLoop({ ...env.ctx, sql }), other = new RunnerLoop(env.ctx);
    let closed = 0;
    (sql.options as unknown as { onclose: () => void }).onclose = () => void closed++;
    try {
      await lapse();
      await mine.tick();
      await mine.settle();
      const { holder } = await lease();
      expect(holder).toBe((mine as any).holder);
      // Quiet: the pass is the first to use the pool again. Busy: other queries made it connect again before.
      for (const busy of [false, true]) {
        // Nothing is held between passes: no transaction, no reserved connection, no session lock.
        expect(await env.sql`select 1 from pg_locks l join pg_stat_activity a using (pid) where a.application_name = ${app}`).toHaveLength(0);
        closed = 0;
        const ended = (await env.sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = ${app}`).length;
        expect(ended).toBeGreaterThan(0);
        while (closed < ended) await Bun.sleep(5); // the driver has heard of each
        if (busy) await Promise.all(Array.from({ length: 8 }, () => sql`select pg_sleep(0.01)`));
        const { until } = await lease();
        await mine.tick();
        await mine.settle();
        expect((await lease()).until.getTime()).toBeGreaterThan(until.getTime());
        await other.tick();
        expect((await lease()).holder).toBe(holder);
      }
    } finally {
      await mine.settle();
      await sql.end();
      await restart();
    }
  });

  test("two that read the same reply post it once, and one whose lease ran out asks the vendor for nothing new", async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    let go = () => {}, reads = 0;
    const gate = new Promise<void>((done) => (go = done));
    const slow = new RunnerLoop(env.ctx, (r, key) => {
      const a = adapterFor(r, key);
      return { ...a, poll: async (s) => { const out = await a.poll(s); reads++; await gate; return out; } };
    });
    const s = (await session(p))!;
    fac.say(s, "Only once.");
    fac.finish(s);
    await lapse();
    await slow.tick();
    while (!reads) await Bun.sleep(5);
    await restart();
    await run();
    expect(await posts(p)).toEqual(["Only once."]);
    go();
    await slow.settle();
    expect(await posts(p)).toEqual(["Only once."]);

    await say(p, "Next");
    await run(1); // offered, and its text saved
    const late = new RunnerLoop(env.ctx);
    await lapse();
    await late.tick();
    (late as any).until = Date.now() + 59_000;
    await late.settle();
    await restart();
    await run();
    expect(fac.heard(s).filter((t) => t.includes("Next"))).toHaveLength(1);
    await finishAll();
  });
});

describe("limits", () => {
  test("a channel that asks for more access than the runner gives: its lead does not start, and says why", async () => {
    const p = await project();
    await merge({ "channels/desk/channel.yaml": LANE("full-access") });
    await say(p, "Hi");
    await run(2);
    expect(await problem(p)).toMatchObject({ code: "runner_access", text: "#desk asks for runtime_mode full-access, and runner cloud gives at most auto, so @sup does not start." });
    expect(await env.sql`select 1 from claims where thread_id = ${await thread(p)}`).toHaveLength(0);
    await merge({ "channels/desk/channel.yaml": LANE("auto-accept-edits") });
    await run();
    expect((await session(p))!.settings["autonomyLevel"]).toBe("low");
    await finishAll();
    await merge({ "channels/desk/channel.yaml": LANE() });
  });

  test("nothing of a sensitive channel goes there", async () => {
    const p = await project();
    await merge({ "channels/desk/channel.yaml": LANE("auto", "  sensitive: true\nops:\n  agents: [sup, sal]\n") });
    await say(p, "Secret");
    await run(2);
    expect((await problem(p))!.code).toBe("runner_sensitive");
    expect(await env.sql`select 1 from claims where thread_id = ${await thread(p)}`).toHaveLength(0);
    await merge({ "channels/desk/channel.yaml": LANE() });
    await run();
    // Nor in the middle of a wake, when the channel turns sensitive.
    const s = (await session(p))!;
    await merge({ "channels/desk/channel.yaml": LANE("auto", "  sensitive: true\nops:\n  agents: [sup, sal]\n") });
    await say(p, "Classified");
    await run(3);
    expect(await wakeOf(p)).toMatchObject({ status: "ended", end_reason: "lead_revoked" });
    expect(fac.heard(s).join()).not.toContain("Classified");
    expect(s.archived).toBe(true);
    await merge({ "channels/desk/channel.yaml": LANE() });
    await run();
    await finishAll();
  });

  test("no more leads awake at once than its capacity", async () => {
    await merge({ "ops/runners.yaml": RUNNERS("  capacity: 1\n") });
    const [p, q] = [await project("sup"), await project("sal")];
    await say(p, "1");
    await say(q, "2");
    await run();
    expect(await env.sql`select 1 from claims where kind = 'lead' and status <> 'ended'`).toHaveLength(1);
    await finishAll();
    await run();
    expect(await env.sql`select 1 from claims where thread_id = any(${[await thread(p), await thread(q)]})`).toHaveLength(2);
    await finishAll();
    await merge({ "ops/runners.yaml": RUNNERS() });
  });

  test("it takes no work, and why says so; an override or a wrapper never names it", async () => {
    await merge({ "channels/jobs/channel.yaml": "schema: 1\nid: ch_jobs\ntitle: Jobs\nprocess:\n  prompt: prompt.md\n  run: { adapter: factory, workspace: main, model: gemini-4-neon, effort: medium }\n  exits: { done: { kind: settle } }\naccess:\n  grants: { work: [member:sup] }\n", "channels/jobs/prompt.md": "Do it.\n" });
    const th = await w.postRoot(env.ctx, ada, "jobs", { title: "A job", body: "x" });
    await run(2);
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    const r = await whyThread(env.ctx, ada, th.id);
    expect([r.candidates, r.reasons[0]]).toEqual([[], "@sup: runner cloud runs project leads only (work: in ops/runners.yaml)"]);
  });

  test("an agent with a machine too: the run says which one a lead wakes on", async () => {
    // It says it offers the same cloud run too: only a runner does.
    await env.sql`insert into hosts (id, member_id, adverts, last_seen_at, leads) values (${id("sup")}, ${id("sup")}, ${env.sql.json({ runs: [{ provider: "codex", model: "gpt-6", efforts: ["medium"] }, { adapter: "factory", provider: "default", model: "gemini-4-neon", efforts: ["medium"] }], workspaces: ["home", "main"], capacity: 1 })}, now(), true)`;
    const p = await project();
    expect(await problem(p)).toBeNull();
    expect(await w.offer(env.ctx, id("sup"), null, false, "lead")).toBeNull();
    await run();
    expect(await session(p)).not.toBeNull();
    await finishAll();
    const [m] = (await (await import("../src/server/views.ts")).members(env.ctx, ada)).members.filter((x) => x.handle === "sup");
    expect((m as any).wrapper.advert.workspaces).toEqual(["home", "main"]);
    await env.sql`delete from hosts where id = ${id("sup")}`;
  });
});

describe("the runner's key and a wake's pass", () => {
  let app: ReturnType<typeof buildApp>;
  let key: string;
  let slug: string;
  const call = async (token: string, method: string, path: string, body?: object, headers: Record<string, string> = {}) => {
    const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  beforeAll(async () => {
    app = buildApp(env.ctx);
    key = (await newRunnerKey(env.ctx, ada, "cloud")).key;
    slug = await project();
    await say(slug, "Work");
    await run();
  });

  test("a key opens nothing but the swap", async () => {
    expect((await call(key, "GET", "/v1/me")).status).toBe(401);
    expect(await env.sql`select 1 from runner_keys where token_hash = ${key}`).toHaveLength(0);
    const bea: Actor = { memberId: id("bea"), sessionKind: "cli" };
    expect(await code(newRunnerKey(env.ctx, bea, "cloud"))).toBe("forbidden");
    expect(await code(newRunnerKey(env.ctx, { ...ada, sessionKind: "claim", claimId: "cl_x" }, "cloud"))).toBe("forbidden");
  });

  test("the pass acts as the lead in that wake alone; it is handed out once, and a second try is told", async () => {
    const wake = await wakeOf(slug), said = await codeFor(slug);
    expect((await call("", "POST", `/v1/claims/${wake.id}/redeem`, { key: "wrong", code: said })).status).toBe(401);
    expect((await call("", "POST", "/v1/claims/cl_none/redeem", { key, code: said })).status).toBe(404);
    // The key and the wake's ID, which others can know, are not enough; and trying them spends nothing.
    for (const body of [{ key }, { key, code: "guess" }]) {
      const no = await call("", "POST", `/v1/claims/${wake.id}/redeem`, body);
      expect([no.status, no.json["code"]]).toEqual([403, "wrong_code"]);
    }
    expect(await env.sql`select 1 from questions where body like '%without the code from the message%'`).toHaveLength(1);
    expect(JSON.stringify(await (await import("../src/server/views.ts")).threadDetail(env.ctx, ada, await thread(slug)))).not.toContain(said);
    const r = await call("", "POST", `/v1/claims/${wake.id}/redeem`, { key, code: said });
    expect(r.status).toBe(200);
    expect(r.json["skill"]["skills/mue/LEAD.md"]).toContain("lead");
    const pass = r.json["token"] as string;
    const other = await project();
    // Its own lead's rights, by the wake it is of, with no header needed; a wake named beside it must be that one.
    const posted = await call(pass, "POST", `/v1/projects/${slug}/wake`, { in: "2h" });
    expect(posted.status).toBe(200);
    expect((await call(pass, "GET", "/v1/me", undefined, { "mue-lead-wake": "cl_other" })).status).toBe(403);
    expect((await call(pass, "GET", "/v1/me", undefined, { "mue-lead-wake": wake.id })).status).toBe(200);
    // Not an own session: it makes no key or ticket, and concludes no other project.
    expect((await call(pass, "POST", "/v1/runners/cloud/key", {})).status).toBe(403);
    expect((await call(pass, "POST", `/v1/projects/${other}/conclude`, {})).status).toBe(403);
    const again = await call("", "POST", `/v1/claims/${wake.id}/redeem`, { key, code: said });
    expect([again.status, again.json["code"]]).toEqual([409, "already_redeemed"]);
    await call("", "POST", `/v1/claims/${wake.id}/redeem`, { key, code: said });
    expect(await env.sql`select 1 from questions where body like '%second time for the pass%'`).toHaveLength(1);

    // An hour after its lease lapsed it stops; within the hour it works.
    await env.sql`update claims set lease_until = now() - interval '59 minutes' where id = ${wake.id}`;
    expect((await call(pass, "GET", "/v1/me")).status).toBe(200);
    await env.sql`update claims set lease_until = now() - interval '61 minutes' where id = ${wake.id}`;
    expect((await call(pass, "GET", "/v1/me")).json["code"]).toBe("claim_superseded");
    await env.sql`update claims set lease_until = now() + interval '5 minutes' where id = ${wake.id}`;
    await finishAll();
    expect((await wakeOf(slug)).status).toBe("ended");
    const ended = await call(pass, "GET", "/v1/me");
    expect([ended.status, ended.json["code"]]).toEqual([409, "claim_superseded"]);
    expect(await code(redeemWake(env.ctx, wake.id, key, null))).toBe("claim_superseded");
    await finishAll();
  });

  test("another runner's wake, or a wrapper's, is not there for this key", async () => {
    const [c] = await env.sql<{ id: string }[]>`insert into claims (id, thread_id, channel_id, member_id, host_id, kind, staged, status, lease_until, config_rev)
      select 'cl_notcloud', lead_thread_id, 'ch_desk', ${id("sup")}, null, 'lead', false, 'active', now() + interval '5 minutes', ${env.snap.rev} from projects where slug = ${slug} returning id`;
    expect(await code(redeemWake(env.ctx, c!.id, key, null))).toBe("not_found");
    await env.sql`delete from claims where id = 'cl_notcloud'`;
  });

  test("a new key ends the old one", async () => {
    const next = (await newRunnerKey(env.ctx, ada, "cloud")).key;
    expect(await code(redeemWake(env.ctx, "cl_x", key, null))).toBe("unauthenticated");
    expect(await code(redeemWake(env.ctx, "cl_x", next, null))).toBe("not_found");
    key = next;
  });

  test("stop ends its leads' runs and passes now, and nothing wakes until it is started again", async () => {
    await say(slug, "More");
    await run();
    const wake = await wakeOf(slug), s = (await session(slug))!;
    const pass = (await redeemWake(env.ctx, wake.id, key, await codeFor(slug))).token;
    expect(await code(switchRunner(env.ctx, { memberId: id("bea"), sessionKind: "cli" }, "cloud", true))).toBe("forbidden");
    await switchRunner(env.ctx, ada, "cloud", true);
    expect((await call(pass, "GET", "/v1/me")).status).toBe(409);
    await run(3);
    expect(await wakeOf(slug)).toMatchObject({ status: "ended", end_reason: "runner_stopped" });
    expect(s.archived).toBe(true);
    await say(slug, "Hello?");
    await run(3);
    expect((await wakeOf(slug)).id).toBe(wake.id);
    expect(await problem(slug)).toMatchObject({ code: "runner_stopped", text: "@sup cannot start: runner cloud is stopped. Your messages wait. An administrator can start it again." });
    expect((await listRunners(env.ctx, ada)).runners[0]).toMatchObject({ state: "stopped", stopped: { by: "ada" } });
    expect(await code(switchRunner(env.ctx, ada, "cloud", true))).toBe("already_stopped");
    await switchRunner(env.ctx, ada, "cloud", false);
    // At once: nothing failed, so there is no pause to wait out.
    await run();
    expect(fac.heard((await session(slug))!).at(-1)).toContain("Hello?");
    await finishAll();
  });
});

describe("what is left behind", () => {
  test("a concluded project's session and computer go; a computer it could not delete is tried again", async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    await finishAll();
    const s = (await session(p))!;
    await content.concludeProject(env.ctx, ada, p, {});
    fac.faults = [{ match: /DELETE \/computers/, status: 500, times: 1 }];
    await run(2);
    expect(s.archived).toBe(true);
    // Not at every pass: the next try is a minute on, or a restart's.
    expect(fac.calls.filter((c) => c === `DELETE /computers/${s.computer}`)).toHaveLength(1);
    await restart();
    await run(2);
    expect(fac.computers.has(s.computer)).toBe(false);
    expect(await env.sql`select 1 from runner_machines where thread_id = ${await thread(p)}`).toHaveLength(0);
  });

  test("a session whose computer was deleted is let go of, not stopped for ever", async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    await finishAll();
    const s = (await session(p))!;
    fac.computers.delete(s.computer);
    await content.concludeProject(env.ctx, ada, p, {});
    await run(2);
    expect(await env.sql`select 1 from runner_sessions where thread_id = ${await thread(p)} and ended_at is null`).toHaveLength(0);
    expect(fac.calls).not.toContain(`POST /sessions/${s.id}/interrupt`);
  });

  test("a runner taken out: its rows are pruned, its leads have none, and its computers are named", async () => {
    const p = await project();
    await say(p, "Hi");
    await run();
    const { name } = [...fac.computers.values()].at(-1)!;
    await merge({ "ops/runners.yaml": null });
    await run(2);
    expect(await env.sql`select 1 from hosts where runner is not null and pruned_at is null`).toHaveLength(0);
    expect((await wakeOf(p)).end_reason).toBe("runner_removed");
    expect((await problem(p))!.code).toBe("no_wrapper");
    expect((await listRunners(env.ctx, ada)).left.map((m) => m.name)).toContain(name);
    await merge({ "ops/runners.yaml": RUNNERS() });
    await run();
  });

  test("drop-runners: every stored revision compiles without them, and no row, key or pass stays", async () => {
    const p = await project();
    await content.editProject(env.ctx, ada, p, { set: { lead_run: { adapter: "factory", model: "gemini-4-neon", effort: "medium" } } });
    expect(await code(dropRunners(env.ctx, adapterFor))).toBe("forbidden");
    await content.editProject(env.ctx, ada, p, { set: { lead_run: null } });
    const r = await dropRunners(env.ctx, adapterFor);
    expect(r.left).toEqual([]);
    expect(fac.computers.size).toBe(0);
    for (const { files } of await env.sql<{ files: Record<string, string> }[]>`select files from config_revisions`) {
      expect(files["ops/runners.yaml"]).toBeUndefined();
      expect(Object.values(files).join("\n")).not.toContain("adapter: factory");
      compile("cf_x", files);
    }
    for (const q of [env.sql`select 1 from runner_keys`, env.sql`select 1 from runners`, env.sql`select 1 from hosts where runner is not null and pruned_at is null`, env.sql`select 1 from sessions where device = 'runner:wake'`, env.sql`select 1 from claims where kind = 'lead' and status <> 'ended'`]) expect(await q).toHaveLength(0);
  });
});

test("reachability: one judgement, for a machine and for a runner", () => {
  const now = Date.now(), h = (ago: number) => ({ adverts: { runs: [] }, draining_at: null, last_seen_at: new Date(now - ago) });
  const at = (machine: any, row: object = {}) => ({ row: { blocked: null, stopped_at: null, ...row }, machine });
  expect(reachability(h(0), null, now)).toBe("online");
  expect(reachability(h(6 * 60_000), null, now)).toBe("offline");
  expect(reachability(undefined, null, now)).toBe("offline");
  for (const [m, r] of [[null, "online"], ["running", "online"], ["paused", "resumable"], ["provisioning", "provisioning"], ["gone", "gone"]] as const) expect(reachability(h(0), at(m), now)).toBe(r);
  expect(reachability(h(6 * 60_000), at("paused"), now)).toBe("offline");
  expect(reachability(h(0), at("running", { blocked: "key_refused" }), now)).toBe("blocked");
  expect(reachability(h(0), at("running", { stopped_at: new Date() }), now)).toBe("blocked");
});

test("only an administrator sees runners", async () => {
  const app = buildApp(env.ctx);
  const get = async (h: string) => (await app.fetch(new Request("http://test/v1/runners", { headers: { authorization: `Bearer ${await createSession(env.ctx, id(h), "cli")}` } }))).status;
  expect([await get("ada"), await get("bea")]).toEqual([200, 403]);
});
