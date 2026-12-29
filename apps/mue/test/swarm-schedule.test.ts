// Schedule-started swarms (ADR 0017, N4 for schedules): a schedule's `swarm:` block, an installation-admin key, lets
// that schedule's own run start a swarm owned by the person it names, within its limit, and lead it from the huddle:
// it waits there, board events wake it, its exit ends the swarm. Every other claim is still refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { createDraft, mergeDraft, type Changes } from "../src/server/config.ts";
import { suspend } from "../src/server/people.ts";
import { opsTick, runSchedule } from "../src/server/schedule.ts";
import * as board from "../src/server/swarm-board.ts";
import * as swarm from "../src/server/swarm-core.ts";
import * as spend from "../src/server/swarm-spend.ts";
import * as views from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { beat, channel, exit, fails, take, threadState, world, type World } from "./swarm-mock.ts";

let env: TestEnv;
let wd: World;
const ctx = () => env.ctx;

const schedule = (id: string, sw: string | null) => `    - id: ${id}\n      cron: "0 3 1 1 *"\n      title: "Audit ${id}"\n${sw ? `      swarm: ${sw}\n` : ""}`;
/** #audit: agent1 and agent3 work its threads, and may ask bob; its schedules may start swarms. */
const audit = (schedules: string, grants = "") => channel("ch_audit", "Audit", `${grants}ops:\n  schedules:\n${schedules}`)
  .replace("    work: [kind:agent]\n", "    work: [member:agent1, member:agent3]\n")
  .replace("    give_up:", "    question: { kind: wait, ask: { pattern: question, to: member:bob, options: optional } }\n    give_up:");
const SCHEDULES = schedule("weekly", "{ owner: bob, limit: 1000000, max_running: 3 }") + schedule("carols", "{ owner: carol, limit: 1000 }") + schedule("plain", null);

/** "ok", or the refusal: a merge's reason, or what validation lists. */
async function why(changes: Changes, actor: Actor): Promise<string> {
  try {
    const d = await createDraft(env.ctx, actor.memberId, changes, "change");
    await mergeDraft(env.ctx, actor, d.id, d.version, d.diff_hash);
    return "ok";
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    return `${e.code}: ${e.message} ${JSON.stringify(e.extra ?? {})}`;
  }
}

/** A thread the schedule `id` made: Run now by `who` (the server records it as a fire would be). */
const ran = async (id: string, who = "ada") => (await runSchedule(ctx(), wd.as(who), "audit", id)).id;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  // agent1 (the schedule's run) may run agent2 (ADR 0004: its manager).
  wd = await world(env, 4, 40, { agent2: "agent1" });
  expect(await why({ "channels/audit/channel.yaml": audit(SCHEDULES) }, wd.as("ada"))).toBe("ok");
});
afterAll(() => env.close());

describe("the swarm: block", () => {
  test("names an active person and a positive limit", async () => {
    const ada = wd.as("ada");
    expect(await why({ "channels/audit/channel.yaml": audit(schedule("x", "{ owner: agent2, limit: 10 }")) }, ada)).toContain("swarm.owner must be a person");
    expect(await why({ "channels/audit/channel.yaml": audit(schedule("x", "{ owner: nobody, limit: 10 }")) }, ada)).toContain("swarm.owner: unknown member 'nobody'");
    expect(await why({ "channels/audit/channel.yaml": audit(schedule("x", "{ owner: bob, limit: 0 }")) }, ada)).toContain("swarm.limit is a positive whole number");
    expect(await why({ "channels/audit/channel.yaml": audit(schedule("x", "{ owner: bob, limit: 10, max_running: 200 }")) }, ada)).toContain("swarm.max_running is a whole number from 1 to 100");
  });

  test("only an installation admin adds or changes it; a channel admin may remove it", async () => {
    const ada = wd.as("ada");
    const carol = wd.as("carol");
    const lab = (schedules: string) => `schema: 1\nid: ch_slab\ntitle: Lab\naccess:\n  grants:\n    admin: [member:carol]\nops:\n  schedules:\n${schedules}`;
    const one = (sw: string | null, title = "Audit x") => schedule("x", sw).replace("Audit x", title);
    expect(await why({ "channels/slab/channel.yaml": lab(one(null)) }, ada)).toBe("ok");
    // Carol administers #slab: she may not name herself (or anyone) the owner, nor raise the limit once ada set it.
    expect(await why({ "channels/slab/channel.yaml": lab(one("{ owner: carol, limit: 10 }")) }, carol)).toContain("ops.schedules[].swarm is an installation-admin key");
    expect(await why({ "channels/slab/channel.yaml": lab(one("{ owner: carol, limit: 10 }")) }, ada)).toBe("ok");
    expect(await why({ "channels/slab/channel.yaml": lab(one("{ owner: carol, limit: 99 }")) }, carol)).toContain("ops.schedules[].swarm is an installation-admin key");
    // A new schedule id with a copy of the block is a new grant too.
    expect(await why({ "channels/slab/channel.yaml": lab(one("{ owner: carol, limit: 10 }") + schedule("y", "{ owner: carol, limit: 10 }")) }, carol)).toContain("installation-admin key");
    // The rest of the schedule is still hers to edit, and removing the block narrows it.
    expect(await why({ "channels/slab/channel.yaml": lab(one("{ owner: carol, limit: 10 }", "Renamed")) }, carol)).toBe("ok");
    expect(await why({ "channels/slab/channel.yaml": lab(one(null, "Renamed")) }, carol)).toBe("ok");
  });

  test("a block is judged by its channel id: a new channel at a moved channel's old path is a new grant", async () => {
    const ada = wd.as("ada");
    const carol = wd.as("carol");
    const lab = (id: string, sw: string | null) => `schema: 1\nid: ${id}\ntitle: Lab\naccess:\n  grants:\n    admin: [member:carol]\nops:\n  schedules:\n${schedule("x", sw)}`;
    const block = "{ owner: carol, limit: 10 }";
    expect(await why({ "channels/mlab/channel.yaml": lab("ch_mlab", block) }, ada)).toBe("ok");
    // Carol moves her channel under its old path and, in the same draft, makes a new channel there with the same block.
    const moveAndCopy: Changes = { "channels/mlab/channel.yaml": lab("ch_mlab2", block), "channels/mlab/old/channel.yaml": lab("ch_mlab", block) };
    expect(await why(moveAndCopy, carol)).toContain("ops.schedules[].swarm is an installation-admin key");
    // The same move without the copy is hers (the channel keeps its own block), and an installation admin may make the copy.
    expect(await why({ "channels/mlab/channel.yaml": lab("ch_mlab2", null), "channels/mlab/old/channel.yaml": lab("ch_mlab", block) }, carol)).toBe("ok");
    expect(await why({ "channels/mlab/channel.yaml": lab("ch_mlab2", block) }, carol)).toContain("ops.schedules[].swarm is an installation-admin key");
    expect(await why({ "channels/mlab/channel.yaml": lab("ch_mlab2", block) }, ada)).toBe("ok");
  });
});

describe("who starts a swarm", () => {
  test("an ordinary claim is still refused, and so is a schedule with no block", async () => {
    const plain = await w.postRoot(ctx(), wd.as("ada"), "audit", { title: "not a schedule's", body: "b" });
    const r = (await take(wd, "agent1", plain.id))!;
    expect((await fails(swarm.start(ctx(), r.actor, plain.id, { goal: "g" }))).message).toBe("a person starts a swarm");
    const p = await ran("plain");
    const rp = (await take(wd, "agent1", p))!;
    expect((await fails(swarm.start(ctx(), rp.actor, p, { goal: "g" }))).message).toBe("a person starts a swarm");
  });

  test("a schedule's fire: its run starts the swarm for the owner the block names, within its limits", async () => {
    // The ops tick fires `weekly` (moved to fire now) and records the thread it made.
    expect(await why({ "channels/audit/channel.yaml": audit(SCHEDULES.replace('"0 3 1 1 *"', '"* * * * *"')) }, wd.as("ada"))).toBe("ok");
    await opsTick(ctx());
    expect(await why({ "channels/audit/channel.yaml": audit(SCHEDULES) }, wd.as("ada"))).toBe("ok");
    const [f] = await env.sql<{ thread_id: string }[]>`select thread_id from schedule_fires where channel_id = 'ch_audit' and schedule_id = 'weekly'`;
    const th = f!.thread_id;
    const r = (await take(wd, "agent1", th))!;
    expect((await fails(swarm.start(ctx(), r.actor, th, { goal: "g", limit: 2_000_000 }))).message).toContain("caps this swarm's limit at 1000000");
    expect((await fails(swarm.start(ctx(), r.actor, th, { goal: "g", max_running: 4 }))).message).toContain("caps max_running at 3");
    const v = await swarm.start(ctx(), r.actor, th, { goal: "audit", seat_channel: "inc" });
    expect(v.owner.handle).toBe("bob");
    expect(v.limit).toBe(1_000_000);
    expect(v.max_running).toBe(3);
    expect(v.seats.map((x) => [x.member.handle, x.role, x.thread_id])).toEqual([["bob", "owner", null], ["agent1", "lead", th]]);
    const [line] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th} and kind = 'event' and body like 'Swarm started%'`;
    expect(line!.body).toContain("Swarm started by schedule `weekly` of #audit for @bob");
    // An agent outside the thread's own claim starts nothing, even on a schedule's thread.
    const other = await ran("weekly");
    expect((await fails(swarm.start(ctx(), wd.as("agent2"), other, { goal: "g" }))).message).toBe("a person starts a swarm");
  });

  test("Run now counts only by the block's owner or an installation admin; a suspended owner starts nothing", async () => {
    const byCarol = await ran("weekly", "carol");
    const rc = (await take(wd, "agent1", byCarol))!;
    expect((await fails(swarm.start(ctx(), rc.actor, byCarol, { goal: "g" }))).message).toContain("was not run by its owner or an installation admin");
    const byBob = await ran("weekly", "bob");
    const rb = (await take(wd, "agent1", byBob))!;
    expect((await swarm.start(ctx(), rb.actor, byBob, { goal: "g", limit: 500 })).limit).toBe(500);
    const forCarol = await ran("carols");
    await suspend(ctx(), wd.as("ada"), "carol", true);
    const rs = (await take(wd, "agent1", forCarol))!;
    expect((await fails(swarm.start(ctx(), rs.actor, forCarol, { goal: "g" }))).message).toContain("@carol, who owns schedule carols's swarms, is suspended");
  });
});

describe("the lead on the huddle", () => {
  test("manages, waits, wakes on board events (not on seat posts), and the owner keeps every owner power", async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "audit", seat_channel: "inc" });
    // The lead invites a worker it may run, sets direction, and may not name a lead or invite people.
    const inv = await swarm.invite(ctx(), lead.actor, th, { member: "agent2", brief: { objective: "hunt" }, limit: 1000 });
    await swarm.set(ctx(), lead.actor, th, { direction: "focus" });
    expect((await fails(swarm.invite(ctx(), lead.actor, th, { member: "agent3", role: "lead" }))).message).toContain("only the swarm's owner names its lead");
    expect((await fails(swarm.invite(ctx(), lead.actor, th, { member: "carol" }))).message).toContain("only the swarm's person owner invites people");

    await swarm.wait(ctx(), lead.actor, th, { summary: "briefed" });
    expect(await threadState(wd, th)).toBe("waiting");
    const worker = (await take(wd, "agent2", inv.thread_id))!;
    // A seat's post in the huddle is the swarm's talk: the lead sleeps on.
    const ev = await swarm.post(ctx(), worker.actor, worker.threadId, { body: "found something" });
    await swarm.sweepSwarms(ctx());
    expect(await threadState(wd, th)).toBe("waiting");
    // A board event wakes it: the huddle is readied, staged for agent1, and its next run is still the lead.
    await board.addItem(ctx(), worker.actor, worker.threadId, { title: "bug", from_message: ev.id });
    expect(await threadState(wd, th)).toBe("ready");
    const again = (await take(wd, "agent1", th))!;
    await swarm.set(ctx(), again.actor, th, { goal: "audit, round 2" });

    // The owner, in his own session: pause, resume, adjust, and stop.
    const bob = wd.as("bob");
    await swarm.pause(ctx(), bob, th, {});
    expect((await fails(swarm.resume(ctx(), again.actor, th, {}))).message).toContain("a person resumes it");
    await swarm.resume(ctx(), bob, th, {});
    await spend.adjust(ctx(), bob, th, { limit: 2_000_000 });
    // Waiting when the owner stops it, the lead is readied to wrap up; its exit then settles the huddle.
    await swarm.wait(ctx(), again.actor, th, {});
    expect((await swarm.stop(ctx(), bob, th)).state).toBe("stopped");
    expect(await threadState(wd, th)).toBe("ready");
    const last = (await take(wd, "agent1", th))!;
    expect((await fails(swarm.wait(ctx(), last.actor, th, {}))).message).toContain("only a seat's own run waits");
    await exit(wd, last, "done", "audited");
    expect(await threadState(wd, th)).toBe("settled");
  });

  test("its exit ends the swarm, as any huddle's does", async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "g", seat_channel: "inc" });
    await exit(wd, lead, "done", "done");
    expect((await swarm.show(ctx(), wd.as("bob"), th)).state).toBe("ended");
  });

  test("once its swarm ends, a reopened huddle is an ordinary thread: unstaged, offered to the channel's workers, never a second swarm", async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "g", seat_channel: "inc" });
    await exit(wd, lead, "done", "done");
    await w.threadVerb(ctx(), wd.as("ada"), th, "reopen");
    expect(await threadState(wd, th)).toBe("ready");
    expect((await env.sql<{ run_for: string | null; run_by: string | null }[]>`select run_for, run_by from threads where id = ${th}`)[0]).toEqual({ run_for: null, run_by: null });
    const next = (await take(wd, "agent3", th))!;
    expect(next.threadId).toBe(th);
    expect((await fails(swarm.start(ctx(), next.actor, th, { goal: "again", seat_channel: "inc" }))).code).toBe("swarm_exists");
  });
});

describe("the huddle readied by anyone goes through its seat's hooks", () => {
  /** A schedule's huddle whose lead (agent1) waits for direction. */
  const waiting = async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "g", seat_channel: "inc" });
    await swarm.wait(ctx(), lead.actor, th, {});
    expect(await threadState(wd, th)).toBe("waiting");
    return th;
  };
  const leadSeat = async (th: string) => (await swarm.show(ctx(), wd.as("bob"), th)).seats.find((x) => x.role === "lead")!;
  const stagedFor = async (th: string) => (await env.sql<{ run_for: string | null }[]>`select run_for from threads where id = ${th}`)[0]!.run_for;
  const wakes: [string, (th: string) => Promise<unknown>][] = [
    ["Reply+Resume", (th) => w.reply(ctx(), wd.as("ada"), th, "carry on", true)],
    ["mue ready", (th) => w.threadVerb(ctx(), wd.as("ada"), th, "ready")],
  ];
  for (const [name, wake] of wakes) {
    test(`${name}: staged for the lead, its seat working, never offered to another worker`, async () => {
      const th = await waiting();
      await wake(th);
      expect(await threadState(wd, th)).toBe("ready");
      expect(await stagedFor(th)).toBe(wd.id("agent1"));
      expect((await leadSeat(th)).state).toBe("working");
      // agent3 works #audit too: the huddle is its lead's alone.
      expect(await take(wd, "agent3", th)).toBeNull();
      expect((await take(wd, "agent1", th))?.threadId).toBe(th);
    });

    test(`${name} while the swarm is paused: held until it resumes, then staged for the lead`, async () => {
      const th = await waiting();
      await swarm.pause(ctx(), wd.as("bob"), th, {});
      await wake(th);
      expect(await threadState(wd, th)).toBe("waiting");
      expect((await leadSeat(th)).paused?.why).toBe("swarm");
      expect(await take(wd, "agent3", th)).toBeNull();
      expect(await take(wd, "agent1", th)).toBeNull();
      await swarm.resume(ctx(), wd.as("bob"), th, {});
      expect(await threadState(wd, th)).toBe("ready");
      expect(await stagedFor(th)).toBe(wd.id("agent1"));
      expect(await take(wd, "agent3", th)).toBeNull();
      expect((await take(wd, "agent1", th))?.threadId).toBe(th);
    });
  }

  /** A schedule's huddle whose lead (agent1), its seat paused by bob, waits on its ask to bob. */
  const askingBob = async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "g", seat_channel: "inc" });
    const seat = (await leadSeat(th)).id;
    await swarm.pause(ctx(), wd.as("bob"), th, { seat });
    await w.exitThread(ctx(), lead.actor, th, { exit: "question", ask: { body: "Which importer?" } });
    expect(await threadState(wd, th)).toBe("waiting");
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and to_kind = 'member' and to_id = ${wd.id("bob")}`;
    return { th, seat, q: q!.id };
  };
  const ask = async (q: string) => ({
    answered: (await env.sql<{ answered_at: Date | null }[]>`select answered_at from questions where id = ${q}`)[0]!.answered_at !== null,
    needs_bob: (await views.needsMe(ctx(), wd.as("bob"))).decide.some((x) => x.id === q),
  });

  test("a seat resume never answers the lead's ask to a person: the huddle waits for the answer, which readies it for the lead", async () => {
    const { th, seat, q } = await askingBob();
    await swarm.resume(ctx(), wd.as("bob"), th, { seat });
    expect(await ask(q)).toEqual({ answered: false, needs_bob: true });
    expect(await threadState(wd, th)).toBe("waiting");
    expect(await take(wd, "agent1", th)).toBeNull();
    await w.answerAsk(ctx(), wd.as("bob"), q, "the CSV one");
    expect(await threadState(wd, th)).toBe("ready");
    expect(await stagedFor(th)).toBe(wd.id("agent1"));
    expect((await leadSeat(th)).state).toBe("working");
    expect(await take(wd, "agent3", th)).toBeNull();
    expect((await take(wd, "agent1", th))?.threadId).toBe(th);
  });

  test("a stop leaves the lead's ask to a person for its answer, which then readies the wrap-up", async () => {
    const { th, q } = await askingBob();
    expect((await swarm.stop(ctx(), wd.as("bob"), th)).state).toBe("stopped");
    expect(await ask(q)).toEqual({ answered: false, needs_bob: true });
    expect(await threadState(wd, th)).toBe("waiting");
    await w.answerAsk(ctx(), wd.as("bob"), q, "wrap up");
    expect(await threadState(wd, th)).toBe("ready");
    expect(await stagedFor(th)).toBe(wd.id("agent1"));
    const last = (await take(wd, "agent1", th))!;
    await exit(wd, last, "done", "audited");
    expect(await threadState(wd, th)).toBe("settled");
  });

  test("the owner's swarm post wakes the waiting lead", async () => {
    const th = await waiting();
    await swarm.post(ctx(), wd.as("bob"), th, { body: "look at the importer" });
    await swarm.sweepSwarms(ctx());
    expect(await threadState(wd, th)).toBe("ready");
    expect(await stagedFor(th)).toBe(wd.id("agent1"));
  });

  test("a working lead spends nothing against the swarm and pauses with it", async () => {
    const th = await ran("weekly");
    const lead = (await take(wd, "agent1", th))!;
    await swarm.start(ctx(), lead.actor, th, { goal: "g", seat_channel: "inc", limit: 10 });
    await beat(wd, lead, 5000);
    expect((await swarm.show(ctx(), wd.as("bob"), th)).spent).toBe(0);
    await swarm.pause(ctx(), wd.as("bob"), th, {});
    expect((await beat(wd, lead)).pause).toBe(true);
    expect(await threadState(wd, th)).toBe("waiting");
    await swarm.resume(ctx(), wd.as("bob"), th, {});
    expect(await threadState(wd, th)).toBe("ready");
    expect(await stagedFor(th)).toBe(wd.id("agent1"));
  });
});
