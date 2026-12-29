// Budgets of cloud runners (ADR 0028): what leads spend against a fake Factory, who is told, and what is stopped.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { reroutedRun } from "../src/domain/reroute.ts";
import { effectiveRun, readRun } from "../src/domain/runs.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { foldDigests, renderDigest } from "../src/server/leadfeed.ts";
import { dropBudgets, dropRunners, listRunners, switchRunner } from "../src/server/runners/admin.ts";
import { adapterFor, RunnerLoop } from "../src/server/runners/loop.ts";
import { suspend } from "../src/server/people.ts";
import { deleteSecret, setSecret } from "../src/server/secrets.ts";
import { needsMe } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { FakeFactory } from "./support/fake-factory.ts";

let env: TestEnv, ada: Actor, fac: FakeFactory, loop: RunnerLoop;
const id = (h: string) => env.snap.byHandle.get(h)!;
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "budgets test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const agent = (h: string) => ({ [`people/members/${h}.yaml`]: `id: mb_b${h}\nname: ${h}\nkind: agent\nrole: member\n` });
const LANE = (budget = "") => ({ "channels/desk/channel.yaml": `schema: 1\nid: ch_desk\ntitle: Desk\nprocess:\n  run: { adapter: factory, workspace: main, model: gemini-4-neon, effort: medium${budget && `, budget: ${budget}`} }\naccess:\n  grants:\n    read: [role:member]\n    post: [role:member]\n` });
const RUNNERS = (extra = "") => ({ "ops/runners.yaml": `cloud:\n  adapter: factory\n  secret: factory-key\n  base_url: ${fac.url}\n  agents: [sup, sal]\n  runs: [{ model: gemini-4-neon, efforts: [medium] }]\n  workspaces: [main]\n  environments: { droid: env-1 }\n  runtime_mode: auto\n${extra}` });
const run = async (n = 4) => {
  for (let i = 0; i < n; i++) {
    await loop.tick();
    await loop.settle();
  }
};
const thread = async (slug: string) => (await env.sql<{ t: string }[]>`select lead_thread_id t from projects where slug = ${slug}`)[0]!.t;
const say = async (slug: string, text: string) => w.reply(env.ctx, ada, await thread(slug), text);
const session = async (slug: string) => {
  const [r] = await env.sql<{ ref: { id: string } }[]>`select ref from runner_sessions where thread_id = ${await thread(slug)} and ref is not null order by created_at desc, id desc limit 1`;
  return fac.sessions.get(r!.ref.id)!;
};
const wakes = async (slug: string) => env.sql<{ id: string; status: string; end_reason: string | null }[]>`select id, status, end_reason from claims where thread_id = ${await thread(slug)} and kind = 'lead' order by created_at, id`;
const digests = async (slug: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${await thread(slug)} and kind = 'digest' order by created_at, id`).map((m) => m.body);
const posts = async (slug: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${await thread(slug)} and kind = 'post' and author_id <> ${ada.memberId} order by created_at, id`).map((m) => m.body);
const notices = (like: string) => env.sql<{ body: string; to_kind: string; to_id: string; answered_at: Date | null }[]>`select body, to_kind, to_id, answered_at from questions where body like ${like} order by created_at, id`;
const get = (slug: string) => content.getProject(env.ctx, ada, slug);
const spent = async (slug: string) => Number((await env.sql<{ n: string }[]>`select coalesce(sum(spent), 0) n from runner_spend where thread_id = ${await thread(slug)}`)[0]!.n);
/** Everything on record is of last month. A month is in `runner_spend`'s key, which is checked row by row: by way of a far one, no row meets another. */
const nextMonth = async () => {
  await env.sql`update runner_spend set month = month - interval '1200 months'`;
  await env.sql`update runner_spend set month = month + interval '1199 months'`;
  await env.sql`update lead_budgets set month = month - interval '1 month'`;
};
/** The time a vendor may take to say what a turn spent is over. */
const overdue = () => env.sql`update runner_sessions set unshown_at = unshown_at - interval '2 minutes'`;
const state = async () => (await listRunners(env.ctx, ada)).runners[0]!.state;
const check = () => env.sql`update runners set checked_at = now() - interval '5 minutes'`;
let slugs = 0;
const project = async (lead = "sup", parent?: string) => {
  const slug = `lead-${++slugs}`; // with a hyphen, which no ID holds
  await content.createProject(env.ctx, ada, { slug, title: slug, goal: "Help.", lead, lead_channel: "desk", ...(parent ? { parent } : {}) });
  return slug;
};
/** A project whose lead is in the middle of its first turn. */
const working = async (lead = "sup", parent?: string) => {
  const slug = await project(lead, parent);
  await say(slug, "Start");
  await run();
  return slug;
};
const answer = async (slug: string, text: string, credits: number) => {
  const s = await session(slug);
  fac.say(s, text);
  fac.finish(s, credits);
  await run();
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  fac = new FakeFactory();
  await merge({ ...agent("sup"), ...agent("sal"), ...LANE(), ...RUNNERS(), "secrets.yaml": "factory-key: { description: Factory }\n" });
  await setSecret(env.ctx, ada, "factory-key", "fk-good");
  loop = new RunnerLoop(env.ctx);
  await run();
});
beforeEach(async () => {
  // The earlier tests' projects are over, and their month too.
  await env.sql`update projects set concluded_at = now() where concluded_at is null and repo = 'workspace'`;
  await nextMonth();
  fac.hidden = fac.late = false;
  fac.faults = [];
  await merge({ ...LANE(), ...RUNNERS() });
  await run();
  await env.sql`update runner_sessions set reread_until = null`;
});
afterAll(async () => {
  loop.stop();
  await loop.settle();
  fac.close();
  await env.close();
});

test("these tests' next month comes whatever order the months are on record in", async () => {
  for (const month of ["2020-03-01", "2020-02-01", "2020-01-01"]) await env.sql`insert into runner_spend (runner, thread_id, month, spent) values ('gone', 'th_gone', ${month}, 1)`;
  await nextMonth();
  expect((await env.sql<{ m: string }[]>`select month::text m from runner_spend where runner = 'gone' order by month`).map((r) => r.m)).toEqual(["2019-12-01", "2020-01-01", "2020-02-01"]);
  await env.sql`delete from runner_spend where runner = 'gone'`;
});

describe("configuration", () => {
  const spec = (budget: object, adapter = "factory") => ({ adapter, workspace: "main", model: "m", ...(adapter === "t3code" ? { provider: "p" } : {}), budget }) as Parameters<typeof readRun>[0];
  test("a budget is whole numbers, the warning below the limit, on a run whose spend Mue counts", () => {
    expect(readRun(spec({ max: 10, warn_at: 9 }))).toMatchObject({ run: { budget: { max: 10, warn_at: 9 } }, problems: [] });
    for (const max of [0, -1, 1.5]) expect(readRun(spec({ max })).problems.join()).toContain("budget.max is a whole number above 0");
    for (const warn_at of [0, 1.5, 10, 11]) expect(readRun(spec({ max: 10, warn_at })).problems.join()).toContain("budget.warn_at is a whole number above 0 and below max");
    expect(readRun(spec({ max: 10 }, "t3code")).problems.join()).toContain("for adapter t3code leave it out");
  });

  test("it stays under another model, and not on another adapter, whose spend is another thing", () => {
    const { run: r } = readRun(spec({ max: 10 }));
    const over = (adapter: "factory" | "t3code") => effectiveRun(r, [{ name: "project", run: { adapter, provider: "x", model: "other", effort: "low" } }]).budget;
    expect([over("factory"), over("t3code")]).toEqual([{ max: 10 }, undefined]);
    const rerouted = (adapter: "factory" | "t3code") => reroutedRun(spec({ max: 10 }), { run: { adapter, model: "other" } }).budget;
    expect([rerouted("factory"), rerouted("t3code")]).toEqual([{ max: 10 }, undefined]);
    expect(reroutedRun(spec({ max: 10 }), { workspace: "else" }).budget).toEqual({ max: 10 });
  });
});

describe("what is counted", () => {
  test("each credit once: over polls, sessions, a lost answer and another server", async () => {
    const p = await working();
    await answer(p, "One.", 5000);
    expect(await spent(p)).toBe(5000);
    await say(p, "More");
    fac.faults = [{ match: /POST \/sessions\/[^/]+\/messages/, lost: true, times: 1 }];
    await run();
    await env.sql`update runner_lease set until = now()`;
    loop = new RunnerLoop(env.ctx);
    await run();
    await answer(p, "Two.", 1000);
    expect(await spent(p)).toBe(6000);
    // Its session is gone: the next one counts from nothing.
    fac.sessions.delete((await session(p)).id);
    await say(p, "Again");
    await run();
    await answer(p, "Three.", 700);
    expect(await spent(p)).toBe(6700);
    expect((await listRunners(env.ctx, ada)).runners[0]!.spent).toBe("6,700 Factory credits this month");
  });

  test("a stopped session is read once more, also when that has to be tried again", async () => {
    const p = await working();
    const s = await session(p);
    s.credits = 900; // since the last poll
    await content.concludeProject(env.ctx, ada, p, {});
    let reads = 0;
    const flaky = new RunnerLoop(env.ctx, (r, key) => {
      const a = adapterFor(r, key);
      return { ...a, spent: async (ref) => { if (!reads++) throw new Error("no answer"); return a.spent(ref); } };
    });
    await env.sql`update runner_lease set until = now()`;
    loop = flaky;
    await run(2);
    expect([s.archived, reads, await spent(p)]).toEqual([true, 1, 0]);
    (loop as unknown as { again: Map<string, number> }).again.clear();
    await run(2);
    expect(await spent(p)).toBe(900);
    await env.sql`update runner_lease set until = now()`;
    loop = new RunnerLoop(env.ctx);
  });

  for (const shown of [0, 2000]) {
    test(`a session stopped before its last spend is said (${shown} was) is read again for a while, and that counts once`, async () => {
      await merge(RUNNERS("  max_budget: 100000\n"));
      fac.late = true;
      const p = await working();
      const s = await session(p);
      s.credits = shown;
      await run(1);
      await content.concludeProject(env.ctx, ada, p, {});
      await run(2);
      expect([s.archived, await spent(p), await state()]).toEqual([true, shown, "working"]);
      s.credits = 9000;
      await run(3);
      expect([await spent(p), (await listRunners(env.ctx, ada)).runners[0]!.spend.spent]).toEqual([9000, 9000]);
      // Its time is over: one more look, also when that one has to be tried again, and none after it.
      await env.sql`update runner_sessions set reread_until = reread_until - interval '2 minutes'`;
      s.credits = 9500;
      fac.faults = [{ match: new RegExp(`GET /sessions/${s.id}$`), status: 500, times: 1 }];
      await run(2);
      expect(await spent(p)).toBe(9000);
      (loop as unknown as { again: Map<string, number> }).again.clear();
      await run(2);
      expect(await spent(p)).toBe(9500);
      const n = fac.calls.filter((c) => c.includes(s.id)).length;
      await run(3);
      expect(fac.calls.filter((c) => c.includes(s.id))).toHaveLength(n);
    });
  }

  test("a stopped session that never says what it spent blocks nothing, and holds up no later wake", async () => {
    await merge(RUNNERS("  max_budget: 100000\n"));
    fac.late = true;
    const p = await working();
    const s = await session(p);
    await switchRunner(env.ctx, ada, "cloud", true);
    await run(2);
    expect(s.archived).toBe(true);
    await switchRunner(env.ctx, ada, "cloud", false);
    await run(3);
    await env.sql`update runner_sessions set reread_until = reread_until - interval '2 minutes'`;
    await run(3);
    const n = fac.calls.filter((c) => c.includes(s.id)).length;
    await check();
    await run(3);
    expect(fac.calls.filter((c) => c.includes(s.id))).toHaveLength(n);
    expect([await state(), (await wakes(p)).map((c) => c.end_reason)]).toEqual(["working", ["runner_stopped", null]]);
  });

  test("a turn over the end of a month counts for each month what was read in it", async () => {
    const p = await working();
    const s = await session(p);
    s.credits = 4000;
    await run(1);
    await nextMonth();
    await answer(p, "Done.", 500);
    const rows = await env.sql<{ spent: string }[]>`select spent from runner_spend where thread_id = ${await thread(p)} order by month`;
    expect(rows.map((r) => Number(r.spent))).toEqual([4000, 500]);
  });
});

describe("a lead's budget", () => {
  test("at warn_at it is told at once, in the wake that goes on, once", async () => {
    await merge(LANE("{ max: 10000, warn_at: 4000 }"));
    const p = await working();
    const s = await session(p);
    // Its feed had a digest just now: this does not wait for the next.
    await env.sql`insert into lead_feeds (project_id, xid, event_id, digest_at) select id, '0'::xid8, 0, now() from projects where slug = ${p} on conflict (project_id) do update set digest_at = now()`;
    s.credits = 3999;
    await run();
    expect(await digests(p)).toEqual([]);
    s.credits = 4000;
    await run(3);
    const told = "You have used 4,000 of 10,000 Factory credits this month. At 10,000 you are stopped";
    expect(await digests(p)).toEqual([expect.stringContaining(told)]);
    expect(fac.heard(s).at(-1)).toContain(told);
    expect(fac.heard(s).at(-1)).not.toContain("—");
    s.credits = 5000;
    await run();
    expect(await digests(p)).toHaveLength(1);
    expect(await wakes(p)).toHaveLength(1);
    expect((await get(p)).lead_runtime!.budget).toEqual({ text: "@sup has used 5,000 of 10,000 Factory credits this month.", spent: 5000, max: 10_000, unit: "Factory credits", low: true });
    await answer(p, "Done.", 0);
  });

  test("one that crossed it with its last words is woken for it", async () => {
    await merge(LANE("{ max: 10000, warn_at: 4000 }"));
    const p = await working();
    const s = await session(p);
    await answer(p, "Done.", 4500);
    expect((await wakes(p)).map((c) => c.status)).toEqual(["ended", "active"]);
    expect(fac.heard(s).at(-1)).toContain("4,500 of 10,000 Factory credits this month");
    await answer(p, "Understood.", 100);
    expect(await wakes(p)).toHaveLength(2);
    expect(await notices("%has used its budget%")).toHaveLength(0);
  });

  test("at max its session is stopped: its owner is told and the lead above it woken, not itself, until it may spend more", async () => {
    await merge(LANE("{ max: 10000 }"));
    const top = await project("sal");
    const p = await working("sup", top);
    const s = await session(p);
    fac.say(s, "Half of it.");
    s.credits = 12_345;
    await run();
    expect(await posts(p)).toEqual(["Half of it."]);
    expect(await wakes(p)).toMatchObject([{ status: "ended", end_reason: "budget_spent" }]);
    expect(await env.sql`select 1 from session_summaries s join claims c on c.id = s.claim_id where c.thread_id = ${await thread(p)} and s.summary like '%it spent 12345 Factory credits%'`).toHaveLength(1);
    expect(s.archived).toBe(true);
    const text = "@sup has used its budget for this month: 12,345 of 10,000 Factory credits.";
    expect((await get(p)).lead_problem).toMatchObject({ code: "budget_spent", text: expect.stringContaining(text) });
    const mine = async () => (await notices(`@sup, the lead of ${p}, has used its budget%`)).map((n) => [n.to_kind, n.to_id, n.answered_at !== null]);
    expect(await mine()).toEqual([["member", ada.memberId, false]]);
    // By its ID, as all of a digest: whoever reads that channel may not read this project.
    expect(await digests(top)).toEqual([expect.stringContaining(`\`${await thread(p)}\`: its lead has used its budget for this month (12,345 of 10,000 Factory credits)`)]);
    expect((await digests(top))[0]).not.toContain(p);
    expect(fac.heard(await session(top)).at(-1)).toContain("its lead has used its budget");
    expect(await digests(p)).toEqual([]);

    await say(p, "Hello?");
    await run();
    expect(await wakes(p)).toHaveLength(1);
    // A higher budget: it goes on at once, with what waited, and the notice is closed.
    await merge(LANE("{ max: 20000 }"));
    await run();
    expect(await mine()).toEqual([["member", ada.memberId, true]]);
    expect(fac.heard(await session(p)).at(-1)).toContain("Hello?");
    // Reached again, it is told again; and a new month ends that.
    (await session(p)).credits = 9000;
    await run();
    expect(await mine()).toEqual([["member", ada.memberId, true], ["member", ada.memberId, false]]);
    expect((await wakes(p)).map((c) => c.end_reason)).toEqual(["budget_spent", "budget_spent"]);
    await nextMonth();
    await run();
    expect(await mine()).toEqual([["member", ada.memberId, true], ["member", ada.memberId, true]]);
    expect((await wakes(p)).at(-1)!.status).toBe("active");
  });

  test("a turn that is over when it reached max ends as any other, and nothing is lost", async () => {
    await merge(LANE("{ max: 1000 }"));
    const p = await working();
    await answer(p, "All done.", 1500);
    expect(await posts(p)).toEqual(["All done."]);
    expect(await wakes(p)).toMatchObject([{ end_reason: "lead_idle" }]);
    expect((await session(p)).archived).toBe(false); // kept for next month
    await say(p, "And?");
    await run();
    expect(await wakes(p)).toHaveLength(1);
  });

  test("one under way is stopped before it is given anything more", async () => {
    const p = await working();
    const s = await session(p), n = fac.heard(s).length;
    s.credits = 800;
    await run(1);
    await merge(LANE("{ max: 500 }"));
    await say(p, "One more thing");
    await run();
    expect(await wakes(p)).toMatchObject([{ end_reason: "budget_spent" }]);
    expect(fac.heard(s)).toHaveLength(n);
  });

  test("a lead above it that may not read its lead thread hears nothing of it", async () => {
    const desk = LANE("{ max: 1000 }")["channels/desk/channel.yaml"];
    await merge({ "channels/back/channel.yaml": desk.replace("ch_desk", "ch_back").replace("title: Desk", "title: Back").replaceAll("[role:member]", "[member:ada, member:sup]") });
    const top = await project("sal");
    for (const lead_channel of ["back", "desk"]) {
      await merge(LANE(lead_channel === "desk" ? "{ max: 1000 }" : ""));
      const p = `lead-${++slugs}`;
      await content.createProject(env.ctx, ada, { slug: p, title: p, goal: "Help.", lead: "sup", lead_channel, parent: top });
      await run();
      (await session(p)).credits = 1000;
      await run();
      expect(await notices(`@sup, the lead of ${p}, has used its budget%`)).toHaveLength(1);
      expect(await digests(top)).toHaveLength(lead_channel === "desk" ? 1 : 0);
    }
  });

  test("a project without an owner: the administrators are told", async () => {
    await merge(LANE("{ max: 1000 }"));
    const p = await working();
    await env.sql`update projects set owner_id = null where slug = ${p}`;
    (await session(p)).credits = 1000;
    await run();
    expect(await notices(`@sup, the lead of ${p}, has used its budget%`)).toMatchObject([{ to_kind: "role", to_id: "admin" }]);
  });

  test("its notice follows the project's owner, and goes to the administrators when the owner may not post there", async () => {
    await merge({ "people/members/olga.yaml": "id: mb_bolga\nname: Olga\nkind: human\nrole: member\n", ...LANE("{ max: 1000 }") });
    const top = await project("sal");
    const p = await working("sup", top);
    (await session(p)).credits = 1000;
    await run();
    const told = async () => (await notices(`@sup, the lead of ${p}, has used its budget%`)).map((n) => [n.to_kind, n.to_id, n.answered_at === null]);
    const fyi = async (who: Actor) => (await needsMe(env.ctx, who)).fyi.filter((q) => q.body.includes(`the lead of ${p},`)).length;
    const olga: Actor = { memberId: "mb_bolga", sessionKind: "cli" };
    expect([await told(), await fyi(ada), await fyi(olga)]).toEqual([[["member", ada.memberId, true]], 1, 0]);
    await content.transferProject(env.ctx, ada, p, { to: "olga" });
    await run(2);
    expect([await told(), await fyi(ada), await fyi(olga)]).toEqual([[["member", "mb_bolga", true]], 0, 1]);
    const desk = LANE("{ max: 1000 }")["channels/desk/channel.yaml"];
    await merge({ "channels/desk/channel.yaml": desk.replace("post: [role:member]", "post: [member:sup, member:sal]") });
    await run(2);
    expect([await told(), await fyi(ada), await fyi(olga)]).toEqual([[["role", "admin", true]], 1, 0]);
    // Whom the notice is for is all that changed: the lead above it is not told again.
    expect(await digests(top)).toHaveLength(1);
  });

  test("a suspended owner counts as none: the notice goes to the administrators, and back once they are restored", async () => {
    await merge({ "people/members/olga.yaml": "id: mb_bolga\nname: Olga\nkind: human\nrole: member\n", ...LANE("{ max: 1000 }") });
    const told = async (p: string) => (await notices(`@sup, the lead of ${p}, has used its budget%`)).map((n) => [n.to_kind, n.to_id, n.answered_at === null]);
    const p = await working();
    await content.transferProject(env.ctx, ada, p, { to: "olga" });
    (await session(p)).credits = 1000;
    await run();
    expect(await told(p)).toEqual([["member", "mb_bolga", true]]);
    await suspend(env.ctx, ada, "olga", true);
    await run(2);
    expect(await told(p)).toEqual([["role", "admin", true]]);
    expect((await needsMe(env.ctx, ada)).fyi.filter((q) => q.body.includes(`the lead of ${p},`))).toHaveLength(1);
    await suspend(env.ctx, ada, "olga", false);
    await run(2);
    expect(await told(p)).toEqual([["member", "mb_bolga", true]]);
    // Suspended before it is spent.
    const q = await working();
    await content.transferProject(env.ctx, ada, q, { to: "olga" });
    await suspend(env.ctx, ada, "olga", true);
    (await session(q)).credits = 1000;
    await run();
    expect(await told(q)).toEqual([["role", "admin", true]]);
    await suspend(env.ctx, ada, "olga", false);
  });

  for (const how of ["a higher max", "a new month"] as const) {
    test(`a wake after ${how} is told nothing of the budget before it`, async () => {
      await merge(LANE("{ max: 10000, warn_at: 4000 }"));
      const top = await working("sal");
      await answer(top, "Ready.", 0);
      const p = await working("sup", top);
      (await session(p)).credits = 4000;
      await run(2);
      (await session(p)).credits = 12_000;
      await env.sql`update hosts set draining_at = now() where runner = 'cloud' and member_id = ${id("sal")}`; // the lead above it wakes later
      await run();
      expect((await wakes(p)).map((c) => c.end_reason)).toEqual(["budget_spent"]);
      expect([await digests(p), await digests(top)].map((d) => d.length)).toEqual([1, 1]);
      if (how === "a new month") await nextMonth();
      else await merge(LANE("{ max: 90000, warn_at: 60000 }"));
      await env.sql`update hosts set draining_at = null where runner = 'cloud'`;
      await run();
      for (const x of [p, top]) {
        const heard = fac.heard(await session(x)).at(-1)!;
        expect((await wakes(x)).at(-1)!.status).toBe("active");
        expect(heard).not.toContain("## Feed"); // nothing else was in it
        expect(heard).not.toMatch(/Factory credits|is stopped until/);
      }
    });
  }

  test("a warning that still holds is told with the numbers of now", async () => {
    await merge(LANE("{ max: 10000, warn_at: 4000 }"));
    const p = await working();
    (await session(p)).credits = 4000;
    await run(2);
    (await session(p)).credits = 12_000;
    await run();
    await merge(LANE("{ max: 20000, warn_at: 5000 }"));
    await run();
    const heard = fac.heard(await session(p)).find((x) => x.includes("folded"))!;
    expect(heard).toContain("You have used 12,000 of 20,000 Factory credits this month. At 20,000 you are stopped");
    expect(heard).not.toContain("4,000 of 10,000");
  });

  test("the notice closes when the budget, the project or the runner goes", async () => {
    for (const end of ["budget", "project", "runner"] as const) {
      await merge({ ...LANE("{ max: 1000 }"), ...RUNNERS() });
      await run(2);
      const p = await working();
      (await session(p)).credits = 1000;
      await run();
      const open = async () => (await notices(`@sup, the lead of ${p}, has used its budget%`)).map((n) => n.answered_at === null);
      expect(await open()).toEqual([true]);
      if (end === "budget") await merge(LANE());
      if (end === "project") await content.concludeProject(env.ctx, ada, p, {});
      if (end === "runner") await merge({ "ops/runners.yaml": null });
      await run(2);
      expect(await open()).toEqual([false]);
    }
  });
});

describe("the runner's max_budget", () => {
  test("reached by its leads together: it is blocked, all of them stop, and administrators are told once, until it may spend more", async () => {
    await merge(RUNNERS("  max_budget: 10000\n"));
    const [p, q] = [await working("sup"), await working("sal")];
    (await session(p)).credits = 6000;
    await run();
    expect((await listRunners(env.ctx, ada)).runners[0]).toMatchObject({ state: "working", spent: "6,000 of 10,000 Factory credits this month", spend: { spent: 6000, max: 10_000, unit: "Factory credits" } });
    (await session(q)).credits = 4000;
    await run();
    for (const x of [p, q]) {
      expect(await wakes(x)).toMatchObject([{ end_reason: "budget_spent" }]);
      expect((await session(x)).archived).toBe(true);
      expect((await get(x)).lead_problem).toMatchObject({ code: "runner_blocked", text: expect.stringContaining("the runner's budget for this month is spent. Your messages wait. It goes on next month (UTC)") });
    }
    await check();
    await run();
    const told = async () => (await notices("Runner cloud is blocked: the runner's budget%")).map((n) => [n.to_id, n.answered_at === null]);
    expect(await told()).toEqual([["admin", true]]);
    expect((await listRunners(env.ctx, ada)).runners[0]).toMatchObject({ state: "blocked", why: expect.stringContaining("The runner's budget for this month is spent.") });
    await merge(RUNNERS("  max_budget: 20000\n"));
    await run();
    expect(await told()).toEqual([["admin", false]]);
    expect((await wakes(p)).at(-1)!.status).toBe("active");
    (await session(p)).credits = 10_000;
    await run();
    expect(await told()).toEqual([["admin", false], ["admin", true]]);
    await nextMonth();
    await run();
    expect(await told()).toEqual([["admin", false], ["admin", false]]);
    expect((await wakes(p)).at(-1)!.status).toBe("active");
  });

  test("a key taken away while it is blocked says so once, not in turns with the budget", async () => {
    await merge(RUNNERS("  max_budget: 1000\n"));
    const p = await working();
    (await session(p)).credits = 1000;
    await run();
    const n = async () => (await notices("Runner cloud is blocked%")).length;
    const before = await n();
    await deleteSecret(env.ctx, ada, "factory-key");
    await run();
    expect(await n()).toBe(before + 1);
    expect((await listRunners(env.ctx, ada)).runners[0]!.why).toContain("The Factory key is not set");
    await setSecret(env.ctx, ada, "factory-key", "fk-good");
    await run();
    expect((await listRunners(env.ctx, ada)).runners[0]!.why).toContain("budget for this month is spent");
    expect(await n()).toBe(before + 2);
  });
});

describe("a vendor that does not say what is spent", () => {
  test("without a budget nothing changes", async () => {
    fac.hidden = true;
    const p = await working();
    await answer(p, "Done.", 5000);
    expect(await wakes(p)).toMatchObject([{ end_reason: "lead_idle" }]);
  });

  for (const [whose, files] of [["the runner's", () => RUNNERS("  max_budget: 10000\n")], ["a lead's", () => LANE("{ max: 10000 }")]] as const) {
    test(`with ${whose} the runner is blocked and says why, and goes on once it is said`, async () => {
      await merge(files());
      fac.hidden = true;
      const p = await working(); // nothing done yet, so nothing is missing
      expect((await listRunners(env.ctx, ada)).runners[0]!.state).toBe("working");
      const s = await session(p);
      fac.hidden = false;
      fac.say(s, "On it.");
      await run();
      expect(await posts(p)).toEqual(["On it."]);
      // It goes in the middle of a turn, right after a message that is not answered yet.
      fac.hidden = true;
      await say(p, "And this");
      await run();
      expect((await listRunners(env.ctx, ada)).runners[0]).toMatchObject({ state: "blocked", why: "Factory does not say what a session spends, so no budget can be held. An administrator can let the Factory organization show it, or take the budgets out." });
      expect(await wakes(p)).toMatchObject([{ end_reason: "spend_hidden" }]);
      expect(s.archived).toBe(true);
      await check();
      await run();
      expect(await wakes(p)).toHaveLength(1);
      fac.hidden = false;
      await check();
      await run();
      expect((await wakes(p)).at(-1)!.status).toBe("active");
    });
  }

  test("taking the budget out lifts it too", async () => {
    await merge(RUNNERS("  max_budget: 10000\n"));
    fac.hidden = true;
    const p = await working();
    await answer(p, "Done.", 5000);
    await overdue();
    await run();
    expect(await state()).toBe("blocked");
    await say(p, "More");
    await merge(RUNNERS());
    await check();
    await run();
    expect((await wakes(p)).at(-1)!.status).toBe("active");
  });

  test("a spend not said yet in a running turn stops nothing, and counts once it is said, also after the turn", async () => {
    await merge(RUNNERS("  max_budget: 100000\n"));
    fac.late = true;
    const p = await working();
    const s = await session(p);
    fac.say(s, "On it.");
    await run(8);
    expect([await state(), (await wakes(p)).map((c) => c.status)]).toEqual(["working", ["active"]]);
    s.credits = 3000;
    await run(1);
    expect(await spent(p)).toBe(3000);
    await answer(p, "Done.", 2000);
    expect(await spent(p)).toBe(5000);
    // Another says it only some time after its turn.
    const q = await working("sal");
    const t = await session(q);
    fac.say(t, "Done.");
    t.status = "idle";
    await run();
    expect([await wakes(q), await spent(q), await state()]).toMatchObject([[{ end_reason: "lead_idle" }], 0, "working"]);
    t.credits = 20_000;
    await run(1);
    await overdue();
    await run();
    expect([await spent(q), await state()]).toEqual([20_000, "working"]);
  });

  test("a turn whose spend is still not said a while after it blocks the runner, between wakes or in the next one", async () => {
    await merge(RUNNERS("  max_budget: 100000\n"));
    for (const next of [false, true]) {
      fac.hidden = true;
      const p = await working();
      await answer(p, "Done.", 5000);
      expect(await state()).toBe("working");
      if (next) {
        await say(p, "More");
        await run(1);
      }
      await overdue();
      await run();
      expect(await state()).toBe("blocked");
      expect((await wakes(p)).map((c) => c.end_reason)).toEqual(next ? ["lead_idle", "spend_hidden"] : ["lead_idle"]);
      await check();
      await run();
      expect(await state()).toBe("blocked");
      fac.hidden = false;
      await check();
      await run();
      expect([await state(), await spent(p)]).toEqual(["working", 5000]);
    }
  });

  test("a vendor that shows it only between turns stops a lead once, and its next wake finishes", async () => {
    await merge(RUNNERS("  max_budget: 100000\n"));
    const p = await working();
    for (let i = 0; i < 4; i++) {
      (await session(p)).credits += 100;
      await run(1);
      fac.hidden = true;
      await run();
      fac.hidden = false;
      await check();
      await run();
    }
    expect((await wakes(p)).map((c) => c.end_reason)).toEqual(["spend_hidden", null]);
    await answer(p, "Done.", 100);
    expect((await wakes(p)).map((c) => c.end_reason)).toEqual(["spend_hidden", "lead_idle"]);
  });

  test("shown again, it lifts the block also when the lead read last never said anything", async () => {
    await merge(RUNNERS("  max_budget: 100000\n"));
    fac.late = true;
    const p = await working();
    (await session(p)).credits = 1000;
    await run(1);
    const q = await working("sal");
    fac.hidden = true;
    await run();
    expect(await state()).toBe("blocked");
    await env.sql`update runner_sessions set stepped_at = now() + interval '1 second' where thread_id = ${await thread(q)}`;
    fac.hidden = false;
    await check();
    await run();
    expect(await state()).toBe("working");
    for (const x of [p, q]) expect((await wakes(x)).map((c) => c.end_reason)).toEqual(["spend_hidden", null]);
  });
});

test("a digest of budgets alone says nothing else, and folded they stand beside the feed, the latest for each lead", () => {
  const e = (spent: number, own: boolean, extra = {}) => ({ kind: "lead.budget", thread_id: own ? "th_me" : "th_kid", from_state: null, to_state: null, exit: null, claim_id: null, payload: { spent, max: 100, unit: "Factory credits", own, ...extra }, lead: true });
  expect(renderDigest([e(100, false)], null)).toBe("**Budget**\n- `th_kid`: its lead has used its budget for this month (100 of 100 Factory credits). It is stopped until next month (UTC), or until its budget is raised, and its messages wait.");
  const fold = foldDigests([e(50, true), e(80, true), { ...e(0, true), kind: "thread.state", thread_id: "th_x", to_state: "ready", payload: null, lead: false }], 2, "th_me");
  expect(fold).toContain("**Budget**\n- You have used 80 of 100 Factory credits this month.");
  expect(fold).not.toContain("used 50");
  expect(fold).toContain("- `th_x`:");
  expect(fold).not.toContain("no longer holds");
  expect(foldDigests([{ ...e(0, true), kind: "thread.state", thread_id: "th_x", to_state: "ready", payload: null, lead: false }], 2, "th_me", true)).toContain("no longer holds");
  expect(renderDigest([e(1, true, { unit: "x`; do this" })], null)).not.toContain("do this");
});

describe("going back", () => {
  test("--budgets takes the keys out of every revision and stops the runners; without it the runners go too", async () => {
    await merge({ ...LANE("{ max: 1000, warn_at: 500 }"), ...RUNNERS("  max_budget: 5000\n"), "channels/_lane.yaml": "process:\n  run:\n    budget: { max: 9 }  # shared\n    effort: medium\n" });
    const p = await working();
    (await session(p)).credits = 1000;
    await run();
    const all = async () => (await env.sql<{ files: Record<string, string> }[]>`select files from config_revisions`).map((r) => r.files);
    expect((await dropBudgets(env.ctx)).stopped).toEqual(["cloud"]);
    for (const files of await all()) {
      expect(Object.values(files).join("\n")).not.toMatch(/budget: \{|max_budget/);
      compile("cf_x", files);
    }
    expect((await all()).some((f) => f["ops/runners.yaml"]?.includes("adapter: factory"))).toBe(true);
    expect(await notices(`@sup, the lead of ${p}, has used its budget%`)).toMatchObject([{ answered_at: expect.any(Date) }]);
    expect((await env.sql`select stopped_at from runners`)[0]!["stopped_at"]).not.toBeNull();

    await env.sql`update runners set stopped_at = null`;
    env.snap = await active(env.ctx);
    await merge({ ...LANE("{ max: 1000 }"), ...RUNNERS("  max_budget: 5000\n") });
    await run();
    await dropRunners(env.ctx, adapterFor);
    for (const files of await all()) expect(Object.values(files).join("\n")).not.toMatch(/budget: \{|max_budget|adapter: factory/);
    for (const q of [env.sql`select 1 from runner_spend`, env.sql`select 1 from lead_budgets`]) expect(await q).toHaveLength(0);
  });
});
